import type { GuestOverview } from "../guests/guest-overview.js";
import { groupByMember, kindLabels, visitsFrom, type AttentionKind } from "../home/home-summary.js";
import type { AdminSnapshot } from "../types.js";

/** Longer mailto links are cut off or ignored by some mail apps. */
const LONGEST_LINK = 1800;
/** One plain address. A comma or bracket could add a second person to the email. */
const ONE_ADDRESS = /^[^\s,;:<>()"@]+@[^\s,;:<>()"@]+$/;

export interface OutreachGroup {
  kind: AttentionKind;
  guests: GuestOverview[];
  /** The guests we may email: they agreed, and we have an address. */
  reachable: GuestOverview[];
  emails: string[];
}

export interface Message {
  subject: string;
  body: string;
}

export const isAddress = (email: string | undefined): email is string => email !== undefined && ONE_ADDRESS.test(email);

export function outreachGroups(guests: GuestOverview[]): OutreachGroup[] {
  // Someone who said no may share an address with someone who said yes.
  const refused = new Set(guests.filter(({ marketingConsent }) => marketingConsent === false).map(({ email }) => email?.toLowerCase()));
  return (Object.keys(kindLabels) as AttentionKind[]).flatMap((kind) => {
    const inGroup = guests.filter(({ attention }) => attention?.kind === kind);
    if (inGroup.length === 0) return [];
    const reachable = inGroup.filter(({ email, marketingConsent }) => isAddress(email) && marketingConsent === true && !refused.has(email.toLowerCase()));
    return [{ kind, guests: inGroup, reachable, emails: [...new Set(reachable.map(({ email }) => email!.toLowerCase()))] }];
  });
}

/** The reward every guest shares, so a group message never promises the wrong one. */
function shared(names: Array<string | undefined>): string | undefined {
  return names[0] !== undefined && names.every((name) => name === names[0]) ? names[0] : undefined;
}

export function suggestedMessage({ kind, guests, reachable }: OutreachGroup, restaurant: string): Message {
  const readers = reachable.length > 0 ? reachable : guests;
  const waiting = shared(readers.map(({ ready }) => ready[0]));
  const next = shared(readers.map((guest) => guest.next?.name));
  const { subject, text } = {
    "one-away": {
      subject: "You are one visit from a reward",
      text: `You are about one visit away from your next reward${next ? `: ${next}` : ""}. Come by soon and finish your card.`
    },
    quiet: {
      subject: "It has been a while",
      text: `We have not seen you in a while and would love to have you back.${waiting ? ` You also have a reward waiting: ${waiting}.` : ""}`
    },
    "reward-ready": {
      subject: "You have a reward waiting",
      text: `You earned a reward and have not used it yet${waiting ? `: ${waiting}` : ""}. Mention it next time you order.`
    }
  }[kind];
  return { subject, body: `Hi,\n\n${text}\n\nSee you soon,\n${restaurant}\n\nIf you would rather not get these emails, reply and tell us.` };
}

/** Opens the owner's own mail app. Guests go in Bcc so they never see each other. */
export function mailtoFor(emails: string[], { subject, body }: Message): string | undefined {
  if (emails.length === 0) return undefined;
  const bcc = emails.map(encodeURIComponent).join(",");
  const link = `mailto:?bcc=${bcc}&subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body.replace(/\r?\n/g, "\r\n"))}`;
  return link.length <= LONGEST_LINK ? link : undefined;
}

/** The server gives one reward per guest and id, so repeating a gift from another tab or after an error cannot double up. */
export function giftId(rewardId: string, at: Date): string {
  const day = [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
  return `gift-${day}-${rewardId}`;
}

/** A second gift that day joins the first audience, so nobody drops out of it. */
export function giftAudience(id: string, guests: GuestOverview[], snapshot: AdminSnapshot): string[] {
  const given = new Set(snapshot.issued_rewards.map(({ issued_reward_id }) => issued_reward_id));
  const earlier = (snapshot.campaigns.segments.find(({ segment_id }) => segment_id === id)?.member_ids ?? [])
    .filter((memberId) => given.has(`${id}:${memberId}`));
  return [...new Set([...earlier, ...guests.map(({ member }) => member.member.member_id)])];
}

export function canReceiveGift({ member, ready }: GuestOverview): boolean {
  return member.member.status === "active" && ready.length === 0;
}

export type CampaignRun = AdminSnapshot["campaigns"]["runs"][number];

export interface CampaignResult {
  campaign: AdminSnapshot["campaigns"]["campaigns"][number];
  reward: string;
  audience: string;
  got: number;
  used: number;
  /** Still usable, so the campaign has to stay. */
  waiting: number;
  /** Guests who ordered again after getting the reward. */
  back: number;
  heldBack: number;
  conversions: number;
  value: number;
  currency: string;
}

export function campaignResults(snapshot: AdminSnapshot): CampaignResult[] {
  const visits = groupByMember(visitsFrom(snapshot.ledger, snapshot.program.earning.rate.unit), ({ memberId }) => memberId);
  return snapshot.campaigns.campaigns.map((campaign) => {
    const { campaign_id: id } = campaign;
    const outcomes = snapshot.campaigns.runs.filter(({ campaign_id }) => campaign_id === id).flatMap(({ outcomes: all }) => all);
    const given = snapshot.issued_rewards.filter(({ issued_reward_id, member_id }) => issued_reward_id === `${id}:${member_id}`);
    const events = snapshot.customer_data.events.filter(({ campaign_id }) => campaign_id === id);
    return {
      campaign,
      reward: snapshot.program.rewards.find(({ reward_id }) => reward_id === campaign.reward_id)?.name ?? campaign.reward_id,
      audience: snapshot.campaigns.segments.find(({ segment_id }) => segment_id === campaign.segment_id)?.name ?? campaign.segment_id,
      got: given.length,
      used: given.filter(({ status }) => status === "redeemed").length,
      waiting: given.filter(({ status, expires_at }) => status === "issued" && (!expires_at || Date.parse(expires_at) > Date.parse(snapshot.generated_at))).length,
      back: given.filter(({ member_id, issued_at }) => (visits.get(member_id)?.at(-1)?.at ?? 0) > Date.parse(issued_at)).length,
      heldBack: new Set(outcomes.filter(({ cohort }) => cohort === "holdout").map(({ member_id }) => member_id)).size,
      conversions: events.length,
      value: events.reduce((total, { value_minor_units }) => total + (value_minor_units ?? 0), 0),
      currency: events.find(({ currency }) => currency)?.currency ?? snapshot.program.currency
    };
  });
}
