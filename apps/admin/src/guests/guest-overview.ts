import { attentionFor, guestName, nextReward, unusedRewards, visitsFrom, type Attention, type AttentionKind, type Visit } from "../home/home-summary.js";
import type { AdminMember, AdminSnapshot } from "../types.js";
import { amountOf } from "./ledger-words.js";

const DAY = 86_400_000;

export interface GuestOverview {
  member: AdminMember;
  name: string;
  email?: string;
  /** Undefined when nothing is on record, which is not the same as "no". */
  marketingConsent?: boolean;
  visits: number;
  firstVisitAt?: string;
  lastVisitAt?: string;
  usualGapDays?: number;
  attention?: Attention;
  next?: { name: string; have: number; need: number };
  /** Rewards the guest could use today. */
  ready: string[];
}

function overviewOf(member: AdminMember, visits: Visit[], snapshot: AdminSnapshot, now: number): GuestOverview {
  const { member_id: memberId, attributes } = member.member;
  const profile = snapshot.customer_data.profiles.find((candidate) => candidate.member_id === memberId);
  const first = visits[0];
  const last = visits.at(-1);
  const next = nextReward(member, snapshot);
  const attention = attentionFor(member, visits, snapshot, now);
  const affordable = snapshot.program.rewards
    .filter(({ cost }) => cost.unit === member.balance.unit && cost.amount <= member.balance.available)
    .map(({ name }) => name);
  const consent = profile?.consent.marketing ?? attributes?.marketing_consent;
  const email = typeof attributes?.email === "string" ? attributes.email : profile?.email;
  return {
    member,
    name: guestName(member.member, snapshot),
    ...(email ? { email } : {}),
    ...(typeof consent === "boolean" ? { marketingConsent: consent } : {}),
    visits: visits.length,
    ...(first && last ? { firstVisitAt: new Date(first.at).toISOString(), lastVisitAt: new Date(last.at).toISOString() } : {}),
    ...(first && last && visits.length > 1 ? { usualGapDays: Math.max(1, Math.round((last.at - first.at) / DAY / (visits.length - 1))) } : {}),
    ...(attention ? { attention } : {}),
    ...(next ? { next: { name: next.name, have: member.balance.available, need: next.cost.amount } } : {}),
    ready: [...unusedRewards(memberId, snapshot, now), ...affordable]
  };
}

export function overviewGuests(snapshot: AdminSnapshot, at: Date): GuestOverview[] {
  const visits = visitsFrom(snapshot.ledger, snapshot.program.earning.rate.unit);
  return snapshot.members.map((member) =>
    overviewOf(member, visits.filter(({ memberId }) => memberId === member.member.member_id), snapshot, at.getTime()));
}

export function matchesGuest({ name, email, member }: GuestOverview, query: string): boolean {
  const wanted = query.trim().toLowerCase();
  return [name, email, member.member.member_id].some((value) => value?.toLowerCase().includes(wanted));
}

function calendarDays(value: string, at: Date): number {
  const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  return Math.round((midnight(at) - midnight(new Date(value))) / DAY);
}

export function daysSince(value: string, at: Date): string {
  const days = calendarDays(value, at);
  if (days <= 0) return "Today";
  return days === 1 ? "Yesterday" : `${days} days ago`;
}

/** The one thing to know about a guest, and what to do about it. */
export function guestAdvice(guest: GuestOverview, at: Date): { title: string; detail: string; tone?: AttentionKind } {
  const { attention, member, next, ready, lastVisitAt, usualGapDays } = guest;
  const { status } = member.member;
  if (status !== "active") return { title: `This account is ${status}`, detail: "It cannot earn or use rewards." };
  if (attention?.kind === "quiet" && lastVisitAt) {
    return {
      title: `Hasn't been in for ${calendarDays(lastVisitAt, at)} days`,
      detail: `Used to come about every ${usualGapDays === 1 ? "day" : `${usualGapDays} days`}. A good time to say hello.`,
      tone: "quiet"
    };
  }
  if (ready.length > 0) {
    return { title: `Has a reward to use: ${ready.join(" or ")}`, detail: "Mention it next time they order.", tone: "reward-ready" };
  }
  if (!lastVisitAt) return { title: "Hasn't visited yet", detail: "Their first order starts their card." };
  if (attention?.kind === "one-away" && next) {
    return { title: `One visit away from: ${next.name}`, detail: "Let them know. It is an easy reason to come back.", tone: "one-away" };
  }
  if (next) {
    return { title: `${amountOf(next.need - next.have, member.balance.unit).replace(/^(\S+)/, "$1 more")} for: ${next.name}`, detail: "On track. Nothing to do right now." };
  }
  return { title: "Nothing to do right now", detail: "There is no further reward to work toward." };
}
