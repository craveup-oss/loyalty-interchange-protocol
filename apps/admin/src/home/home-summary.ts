import type { AdminMember, AdminSnapshot, LedgerEntry } from "../types.js";
import { memberName } from "../format.js";

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const WEEKS_SHOWN = 8;
const QUIET_AFTER_DAYS = 21;
const REGULAR_VISITS = 3;

export type AttentionKind = "quiet" | "one-away" | "reward-ready";

export interface AttentionItem {
  memberId: string;
  name: string;
  kind: AttentionKind;
  reason: string;
}

export interface WeekOfVisits {
  startsAt: string;
  first: number;
  returning: number;
}

export interface HomeSummary {
  week: { visits: number; guests: number; returning: number; previousVisits: number };
  attention: AttentionItem[];
  counts: Record<AttentionKind, number>;
  weeks: WeekOfVisits[];
}

interface Visit {
  memberId: string;
  at: number;
  earned: number;
  isFirst: boolean;
}

/** Orders that earned something and were not fully taken back, oldest first. */
function visitsFrom(ledger: LedgerEntry[], unit: string): Visit[] {
  const inUnit = ledger.filter((entry) => (entry.unit ?? unit) === unit);
  const takenBack = inUnit.filter(({ operation, amount }) => operation !== "accrual" && operation !== "redemption" && amount < 0);
  const seen = new Set<string>();
  return inUnit
    .filter(({ operation, amount }) => operation === "accrual" && amount > 0)
    .map((entry) => ({
      memberId: entry.member_id,
      at: Date.parse(entry.occurred_at),
      earned: entry.amount + takenBack
        .filter((other) => other.related_entry_id === entry.entry_id || (entry.order_id !== undefined && other.order_id === entry.order_id))
        .reduce((sum, { amount }) => sum + amount, 0)
    }))
    .filter(({ earned }) => earned > 0)
    .sort((left, right) => left.at - right.at)
    .map((visit) => {
      const isFirst = !seen.has(visit.memberId);
      seen.add(visit.memberId);
      return { ...visit, isFirst };
    });
}

function attentionFor(guest: AdminMember, visits: Visit[], snapshot: AdminSnapshot, now: number): Omit<AttentionItem, "memberId" | "name"> | undefined {
  const last = visits.at(-1);
  const quietDays = last ? Math.floor((now - last.at) / DAY) : 0;
  if (visits.length >= REGULAR_VISITS && quietDays >= QUIET_AFTER_DAYS) {
    return { kind: "quiet", reason: `${visits.length} visits, then nothing for ${quietDays} days` };
  }

  const waiting = snapshot.issued_rewards.find((reward) =>
    reward.member_id === guest.member.member_id && reward.status === "issued" &&
    (!reward.expires_at || Date.parse(reward.expires_at) > now));
  if (waiting) {
    const reward = snapshot.program.rewards.find(({ reward_id }) => reward_id === waiting.reward_id);
    return { kind: "reward-ready", reason: `${reward?.name ?? "Reward"} earned, not used yet` };
  }

  const next = snapshot.program.rewards
    .filter(({ cost }) => cost.unit === guest.balance.unit && cost.amount > guest.balance.available)
    .sort((left, right) => left.cost.amount - right.cost.amount)[0];
  if (!next || visits.length === 0) return undefined;
  const usual = visits.reduce((sum, { earned }) => sum + earned, 0) / visits.length;
  if (next.cost.amount - guest.balance.available > usual) return undefined;
  const distance = guest.balance.unit === "stamps" ? "1 visit" : "About 1 visit";
  return { kind: "one-away", reason: `${distance} away from: ${next.name}` };
}

const priority: AttentionKind[] = ["one-away", "quiet", "reward-ready"];

/** What an owner needs to know today, worked out from the ledger. */
export function summarizeHome(snapshot: AdminSnapshot, at: Date): HomeSummary {
  const now = at.getTime();
  const visits = visitsFrom(snapshot.ledger, snapshot.program.earning.rate.unit);
  const between = (from: number, until: number) => visits.filter((visit) => visit.at > from && visit.at <= until);
  const thisWeek = between(now - WEEK, now);

  const attention = snapshot.members
    .filter(({ member }) => member.status === "active")
    .flatMap((guest) => {
      const own = visits.filter(({ memberId }) => memberId === guest.member.member_id);
      const found = attentionFor(guest, own, snapshot, now);
      return found ? [{ memberId: guest.member.member_id, name: memberName(guest.member.attributes, guest.member.member_id), ...found }] : [];
    })
    .sort((left, right) => priority.indexOf(left.kind) - priority.indexOf(right.kind));
  const count = (kind: AttentionKind) => attention.filter((item) => item.kind === kind).length;

  return {
    week: {
      visits: thisWeek.length,
      guests: new Set(thisWeek.map(({ memberId }) => memberId)).size,
      returning: new Set(thisWeek.filter(({ isFirst }) => !isFirst).map(({ memberId }) => memberId)).size,
      previousVisits: between(now - 2 * WEEK, now - WEEK).length
    },
    attention,
    counts: { quiet: count("quiet"), "one-away": count("one-away"), "reward-ready": count("reward-ready") },
    weeks: Array.from({ length: WEEKS_SHOWN }, (_, index) => {
      const until = now - (WEEKS_SHOWN - 1 - index) * WEEK;
      const inWeek = between(until - WEEK, until);
      const first = inWeek.filter(({ isFirst }) => isFirst).length;
      return { startsAt: new Date(until - WEEK).toISOString(), first, returning: inWeek.length - first };
    })
  };
}
