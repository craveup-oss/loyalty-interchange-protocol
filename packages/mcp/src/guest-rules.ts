/**
 * The rules Admin uses on Home and Members, so an assistant and the screen say
 * the same thing about a guest. Admin keeps its own copy in
 * apps/admin/src/home/home-summary.ts and guests/guest-overview.ts;
 * apps/admin/src/home/assistant-rules.test.ts fails as soon as the two disagree.
 * It imports only plain-text.ts, so the browser can use this file too.
 */
import { addressesIn, digitsOf, numbersIn, plainText, westernDigits } from "./plain-text.js";

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const WEEKS_SHOWN = 8;
const QUIET_AFTER_DAYS = 21;
const REGULAR_VISITS = 3;

export type AttentionKind = "one-away" | "quiet" | "reward-ready";

/** The order Admin lists guests in. */
export const attentionKinds: AttentionKind[] = ["one-away", "quiet", "reward-ready"];

export const kindLabels: Record<AttentionKind, string> = {
  "one-away": "Almost there",
  quiet: "Gone quiet",
  "reward-ready": "Reward waiting"
};

/** The part of the Admin snapshot these rules read. */
export interface GuestSnapshot {
  generated_at: string;
  program: {
    name: string;
    earning: { rate: { unit: string } };
    rewards: Array<{
      reward_id: string;
      name: string;
      cost: { amount: number; unit: string };
      available_from?: string | undefined;
      available_until?: string | undefined;
    }>;
  };
  members: Array<{
    member: {
      member_id: string;
      status: string;
      joined_at: string;
      identities?: Array<{ issuer?: string | undefined }> | undefined;
      attributes?: { name?: unknown; email?: unknown; phone?: unknown; marketing_consent?: unknown } | undefined;
    };
    balance: { unit: string; available: number };
    balances?: Array<{ unit: string; available: number }> | undefined;
  }>;
  ledger: Array<{
    entry_id: string;
    member_id: string;
    operation: string;
    amount: number;
    unit?: string | undefined;
    occurred_at: string;
    related_entry_id?: string | undefined;
    order_id?: string | undefined;
  }>;
  issued_rewards: Array<{
    issued_reward_id?: string | undefined;
    member_id: string;
    reward_id: string;
    status: string;
    issued_at?: string | undefined;
    expires_at?: string | undefined;
    redeemed_at?: string | undefined;
    cancelled_at?: string | undefined;
    has_cancellation_reason?: boolean | undefined;
    artifact?: { type: "code" | "qr_code" } | undefined;
  }>;
  reservations?: Array<{
    member_id?: string | undefined;
    reward_id?: string | undefined;
    issued_reward_id?: string | undefined;
    order_id?: string | undefined;
    location_id?: string | undefined;
    status: string;
    created_at?: string | undefined;
    expires_at?: string | undefined;
  }> | undefined;
  customer_data: {
    profiles: Array<{
      member_id: string;
      display_name?: string | undefined;
      email?: string | undefined;
      phone?: string | undefined;
      birth_date?: string | undefined;
      consent: { marketing: boolean; source: string };
    }>;
  };
  /** Worked out before contact details are dropped. Without it, they are compared here. */
  refused_contacts?: RefusedContacts;
  /** Worked out before contact details are dropped. Stores only member IDs, never raw contacts. */
  identity_signals?: IdentitySignals;
}

/**
 * Non-PII identity conflict signals worked out before contact details are
 * dropped. Never stores email addresses, phone numbers, or relay domains.
 */
export interface IdentitySignals {
  /** Member IDs whose email uses Apple Private Relay (`@privaterelay.appleid.com`). */
  apple_private_relay: string[];
  /** Groups of 2+ member IDs sharing a normalized phone number (last 10 digits). */
  shared_phone_groups: string[][];
  /** Groups of 2+ member IDs sharing a normalized email address. */
  shared_email_groups: string[][];
}

/** IDs of guests who share an email address or phone number with someone who said no to marketing. */
export interface RefusedContacts {
  /** No marketing at all: the email address is refused, or the phone number is and there is no address. */
  all: string[];
  phone: string[];
}

export interface Visit {
  memberId: string;
  at: number;
  earned: number;
  isFirst: boolean;
}

export interface Attention {
  kind: AttentionKind;
  reason: string;
}

export interface GuestFacts {
  memberId: string;
  status: string;
  joinedAt: string;
  /** As the guest or an import wrote it. Undefined when there is none. */
  name?: string;
  email?: string;
  phone?: string;
  birthDate?: string;
  /** Undefined when nothing is on record, which is not the same as "no". */
  marketingConsent?: boolean;
  /** What a no from another guest at the same address or number rules out. */
  refused?: "all" | "phone";
  balance: { unit: string; available: number };
  visits: Visit[];
  firstVisitAt?: string;
  lastVisitAt?: string;
  usualGapDays?: number;
  attention?: Attention;
  next?: { name: string; have: number; need: number };
  /** Rewards the guest could use today. */
  ready: string[];
}

export interface WeekOfVisits {
  startsAt: string;
  first: number;
  returning: number;
}

export interface GuestSummary {
  /** The moment the server took the snapshot. Every day count is measured from it. */
  at: Date;
  week: { visits: number; guests: number; returning: number; previousVisits: number };
  weeks: WeekOfVisits[];
  counts: Record<AttentionKind, number>;
  guests: GuestFacts[];
  /** Guests worth a look, in the order Admin shows them. */
  attention: Array<GuestFacts & { attention: Attention }>;
}

type Member = GuestSnapshot["members"][number];
type Profile = GuestSnapshot["customer_data"]["profiles"][number];

/** Orders that earned something and were not fully taken back, oldest first. */
function visitsFrom(ledger: GuestSnapshot["ledger"], unit: string): Visit[] {
  const inUnit = ledger.filter((entry) => (entry.unit ?? unit) === unit);
  const earning = new Set(inUnit.filter(({ operation }) => operation === "accrual").map(({ entry_id }) => entry_id));
  // Expired stamps were still earned on a real visit, so they are not taken back.
  const takenBack = new Map<string, number>();
  for (const { operation, amount, related_entry_id: entryId, order_id: orderId } of inUnit) {
    if (amount >= 0 || ["accrual", "redemption", "expiration"].includes(operation)) continue;
    const key = entryId !== undefined && earning.has(entryId) ? `entry:${entryId}` : `order:${orderId}`;
    takenBack.set(key, (takenBack.get(key) ?? 0) + amount);
  }
  const seen = new Set<string>();
  return inUnit
    .filter(({ operation, amount }) => operation === "accrual" && amount > 0)
    .map((entry) => ({
      memberId: entry.member_id,
      at: Date.parse(entry.occurred_at),
      earned: entry.amount + (takenBack.get(`entry:${entry.entry_id}`) ?? 0)
        + (entry.order_id === undefined ? 0 : takenBack.get(`order:${entry.order_id}`) ?? 0)
    }))
    .filter(({ earned }) => earned > 0)
    .sort((left, right) => left.at - right.at)
    .map((visit) => {
      const isFirst = !seen.has(visit.memberId);
      seen.add(visit.memberId);
      return { ...visit, isFirst };
    });
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
}

export function calendarDays(from: Date, to: Date): number {
  const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  return Math.round((midnight(to) - midnight(from)) / DAY);
}

/** A no in either place wins, and a guest nobody asked has not said no. */
function consentOf(profile: Profile | undefined, recorded: unknown): boolean | undefined {
  const answers = [profile?.consent.source === "not_asked" ? undefined : profile?.consent.marketing, recorded]
    .filter((answer) => typeof answer === "boolean");
  return answers.length > 0 ? answers.every(Boolean) : undefined;
}

const text = (value: unknown) => typeof value === "number" ? String(value) : typeof value === "string" && value ? value : undefined;
const contactOf = ({ member }: Member, profile: Profile | undefined) => ({
  email: profile?.email || text(member.attributes?.email),
  phone: profile?.phone || text(member.attributes?.phone),
  consent: consentOf(profile, member.attributes?.marketing_consent)
});

/** Erased guests keep their ledger, but nothing that says who they were. */
export const isErasedMember = ({ member }: Member): boolean =>
  member.identities?.some(({ issuer }) => issuer === "lip-erasure") ?? false;

/** Erased guests keep their ledger, but nothing that says who they were. */
function profileFinder({ customer_data: { profiles } }: GuestSnapshot): (guest: Member) => Profile | undefined {
  const byId = new Map(profiles.map((profile) => [profile.member_id, profile]));
  return (guest) => isErasedMember(guest) ? undefined : byId.get(guest.member.member_id);
}

const MAX_PHONE_LENGTH = 64;
const PHONE_EXTENSION = /(?<=\d)[\s,;(\[\p{Pd}]*(?:(?:extn?|extension|ex|x)[#\-.:=\s\p{Pd}]*\d+|#\s*\d+|,+\s*\d+)[\s)\]]*$/iu;
const PLAIN_BASE_PHONE = /^(?:tel:\s*)?\+?[\d\s().\p{Pd}]+$/iu;
const REPEATED_TEN = /^(\d)\1{9}$/;

/**
 * Normalized phone key after normalizing digits and stripping labeled
 * extensions, or "" when over 64 chars, unrecognized text remains, repeated
 * placeholder digits appear, or digit length does not fit US/international rules.
 */
export function normalizedPhone(phone: string | undefined): string {
  const normalized = westernDigits(plainText(phone));
  if (normalized.length === 0 || normalized.length > MAX_PHONE_LENGTH) return "";
  const withoutExtension = normalized.replace(PHONE_EXTENSION, "").trim();
  if (!PLAIN_BASE_PHONE.test(withoutExtension)) return "";
  const hasPlus = /^(?:tel:\s*)?\+/iu.test(withoutExtension);
  const digits = digitsOf(withoutExtension);
  if (hasPlus) {
    if (digits.startsWith("1")) return digits.length === 11 && !REPEATED_TEN.test(digits.slice(1)) ? digits.slice(1) : "";
    if (digits.length < 10 || digits.length > 15) return "";
    return REPEATED_TEN.test(digits.slice(-10)) ? "" : `+${digits}`;
  }
  if (digits.length === 10) return REPEATED_TEN.test(digits) ? "" : digits;
  if (digits.length === 11 && digits.startsWith("1")) return REPEATED_TEN.test(digits.slice(1)) ? "" : digits.slice(1);
  return "";
}

/**
 * Computes duplicate-account signals from contact details and discards all raw
 * emails and phone numbers immediately. Erased guests are excluded entirely.
 */
export function identitySignals(snapshot: GuestSnapshot): IdentitySignals {
  const profileOf = profileFinder(snapshot);
  const byPhone = new Map<string, Set<string>>();
  const byEmail = new Map<string, Set<string>>();
  const relayMembers = new Set<string>();
  const add = (map: Map<string, Set<string>>, key: string, memberId: string) => {
    if (!key) return;
    const group = map.get(key);
    if (group) group.add(memberId);
    else map.set(key, new Set([memberId]));
  };

  for (const guest of snapshot.members) {
    if (isErasedMember(guest)) continue;
    const { member_id: id, attributes } = guest.member;
    const profile = profileOf(guest);
    const emails = new Set([...addressesIn(profile?.email), ...addressesIn(text(attributes?.email))]);
    for (const email of emails) {
      add(byEmail, email, id);
      if (email.endsWith("@privaterelay.appleid.com")) relayMembers.add(id);
    }
    const phones = new Set([normalizedPhone(profile?.phone), normalizedPhone(text(attributes?.phone))]);
    for (const phone of phones) add(byPhone, phone, id);
  }

  const groupsOf = (map: Map<string, Set<string>>) =>
    [...map.values()]
      .filter((group) => group.size > 1)
      .map((group) => [...group].sort());

  return {
    apple_private_relay: [...relayMembers].sort(),
    shared_phone_groups: groupsOf(byPhone),
    shared_email_groups: groupsOf(byEmail)
  };
}

/** A no wins for everyone who shares the address or number it came from. */
export function refusedContacts(snapshot: GuestSnapshot): RefusedContacts {
  const profileOf = profileFinder(snapshot);
  const contacts = snapshot.members.map((guest) => {
    const { member_id: id, attributes } = guest.member;
    const profile = profileOf(guest);
    // Both records count, because either can hold the address or number a guest gave with their no.
    return {
      id,
      consent: consentOf(profile, attributes?.marketing_consent),
      emails: [...addressesIn(profile?.email), ...addressesIn(text(attributes?.email))],
      phones: [...numbersIn(profile?.phone), ...numbersIn(text(attributes?.phone))]
    };
  });
  const saidNo = contacts.filter(({ consent }) => consent === false);
  const emails = new Set(saidNo.flatMap((contact) => contact.emails));
  const phones = new Set(saidNo.flatMap((contact) => contact.phones));
  const byEmail = contacts.filter((contact) => contact.emails.some((address) => emails.has(address)));
  const byPhone = contacts.filter((contact) => contact.phones.some((number) => phones.has(number)));
  return {
    all: [...byEmail, ...byPhone.filter((contact) => contact.emails.length === 0)].map(({ id }) => id),
    phone: byPhone.map(({ id }) => id)
  };
}

function attentionFor(guest: Omit<GuestFacts, "attention">, unused: string[], now: number): Attention | undefined {
  if (guest.status !== "active") return undefined;
  const { visits, next, balance } = guest;
  const last = visits.at(-1);
  const quietDays = last ? calendarDays(new Date(last.at), new Date(now)) : 0;
  if (visits.length >= REGULAR_VISITS && quietDays >= QUIET_AFTER_DAYS) {
    return { kind: "quiet", reason: `${visits.length} visits, then nothing for ${quietDays} days` };
  }
  if (unused[0]) return { kind: "reward-ready", reason: `${unused[0]} earned, not used yet` };
  if (!next || visits.length === 0) return undefined;
  const usual = visits.reduce((sum, { earned }) => sum + earned, 0) / visits.length;
  if (next.need - next.have > usual) return undefined;
  return { kind: "one-away", reason: `${balance.unit === "stamps" ? "1 visit" : "About 1 visit"} away from: ${next.name}` };
}

function factsFor({ member, balance }: Member, visits: Visit[], profile: Profile | undefined, unused: string[], refused: GuestFacts["refused"], snapshot: GuestSnapshot, now: number): GuestFacts {
  const { attributes } = member;
  const recordedName = typeof attributes?.name === "string" && attributes.name.trim() ? attributes.name : undefined;
  const name = profile?.display_name ?? recordedName;
  const { email, phone, consent } = contactOf({ member, balance }, profile);
  const first = visits[0];
  const last = visits.at(-1);
  const sameUnit = snapshot.program.rewards.filter(({ cost }) => cost.unit === balance.unit);
  const next = sameUnit.filter(({ cost }) => cost.amount > balance.available).sort((left, right) => left.cost.amount - right.cost.amount)[0];
  const facts: Omit<GuestFacts, "attention"> = {
    memberId: member.member_id,
    status: member.status,
    joinedAt: member.joined_at,
    ...(name === undefined ? {} : { name }),
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    ...(profile?.birth_date ? { birthDate: profile.birth_date } : {}),
    ...(consent === undefined ? {} : { marketingConsent: consent }),
    ...(refused ? { refused } : {}),
    balance: { unit: balance.unit, available: balance.available },
    visits,
    ...(first && last ? { firstVisitAt: new Date(first.at).toISOString(), lastVisitAt: new Date(last.at).toISOString() } : {}),
    ...(first && last && visits.length > 1 ? { usualGapDays: Math.max(1, Math.round((last.at - first.at) / DAY / (visits.length - 1))) } : {}),
    ...(next ? { next: { name: next.name, have: balance.available, need: next.cost.amount } } : {}),
    ready: [...unused, ...sameUnit.filter(({ cost }) => cost.amount <= balance.available).map(({ name: reward }) => reward)]
  };
  const attention = attentionFor(facts, unused, now);
  return { ...facts, ...(attention ? { attention } : {}) };
}

/** What Admin Home and Members show, worked out from the ledger. */
export function summarizeGuests(snapshot: GuestSnapshot): GuestSummary {
  const at = new Date(snapshot.generated_at);
  const now = at.getTime();
  const visits = visitsFrom(snapshot.ledger, snapshot.program.earning.rate.unit);
  const visitsByGuest = groupBy(visits, ({ memberId }) => memberId);
  const profileOf = profileFinder(snapshot);
  const refused = snapshot.refused_contacts ?? refusedContacts(snapshot);
  const refusedAll = new Set(refused.all);
  const refusedPhone = new Set(refused.phone);
  const rewardNames = new Map(snapshot.program.rewards.map(({ reward_id, name }) => [reward_id, name]));
  // Rewards already given to a guest that can still be used.
  const unused = groupBy(
    snapshot.issued_rewards.filter(({ status, expires_at }) => status === "issued" && (!expires_at || Date.parse(expires_at) > now)),
    ({ member_id }) => member_id
  );

  const guests = snapshot.members.map((guest) => {
    const { member_id: memberId } = guest.member;
    return factsFor(
      guest,
      visitsByGuest.get(memberId) ?? [],
      profileOf(guest),
      (unused.get(memberId) ?? []).map(({ reward_id }) => rewardNames.get(reward_id) ?? "Reward"),
      refusedAll.has(memberId) ? "all" : refusedPhone.has(memberId) ? "phone" : undefined,
      snapshot,
      now
    );
  });
  const attention = guests
    .filter((guest): guest is GuestFacts & { attention: Attention } => guest.attention !== undefined)
    .sort((left, right) => attentionKinds.indexOf(left.attention.kind) - attentionKinds.indexOf(right.attention.kind));
  const count = (kind: AttentionKind) => attention.filter((guest) => guest.attention.kind === kind).length;
  const between = (from: number, until: number) => visits.filter((visit) => visit.at > from && visit.at <= until);
  const thisWeek = between(now - WEEK, now);

  return {
    at,
    week: {
      visits: thisWeek.length,
      guests: new Set(thisWeek.map(({ memberId }) => memberId)).size,
      returning: new Set(thisWeek.filter(({ isFirst }) => !isFirst).map(({ memberId }) => memberId)).size,
      previousVisits: between(now - 2 * WEEK, now - WEEK).length
    },
    weeks: Array.from({ length: WEEKS_SHOWN }, (_, index) => {
      const until = now - (WEEKS_SHOWN - 1 - index) * WEEK;
      const inWeek = between(until - WEEK, until);
      const first = inWeek.filter(({ isFirst }) => isFirst).length;
      return { startsAt: new Date(until - WEEK).toISOString(), first, returning: inWeek.length - first };
    }),
    counts: { quiet: count("quiet"), "one-away": count("one-away"), "reward-ready": count("reward-ready") },
    guests,
    attention
  };
}

/** "1 stamp", "500 points". */
export function amountOf(amount: number, unit: string): string {
  return `${new Intl.NumberFormat("en-US").format(amount)} ${amount === 1 ? unit.replace(/s$/, "") : unit}`;
}

/** The one thing to know about a guest, and what to do about it. */
export function guestAdvice(guest: GuestFacts, at: Date): { title: string; detail: string; tone?: AttentionKind } {
  const { attention, status, next, ready, lastVisitAt, usualGapDays, balance } = guest;
  if (status !== "active") return { title: `This account is ${status}`, detail: "It cannot earn or use rewards." };
  if (attention?.kind === "quiet" && lastVisitAt) {
    return {
      title: `Hasn't been in for ${calendarDays(new Date(lastVisitAt), at)} days`,
      detail: `Used to come about every ${usualGapDays === 1 ? "day" : `${usualGapDays} days`}. A good time to say hello.`,
      tone: "quiet"
    };
  }
  if (attention?.kind === "one-away" && next) {
    const also = ready.length > 0 ? ` They can already use: ${ready.join(" or ")}.` : "";
    return { title: `One visit away from: ${next.name}`, detail: `Let them know. It is an easy reason to come back.${also}`, tone: "one-away" };
  }
  if (ready.length > 0) {
    return { title: `Has a reward to use: ${ready.join(" or ")}`, detail: "Mention it next time they order.", tone: "reward-ready" };
  }
  if (!lastVisitAt) return { title: "Hasn't visited yet", detail: "Their first order starts their card." };
  if (next) {
    return { title: `${amountOf(next.need - next.have, balance.unit).replace(/^(\S+)/, "$1 more")} for: ${next.name}`, detail: "On track. Nothing to do right now." };
  }
  return { title: "Nothing to do right now", detail: "There is no further reward to work toward." };
}
