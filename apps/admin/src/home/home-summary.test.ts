import { describe, expect, it } from "vitest";
import type { AdminMember, AdminSnapshot, LedgerEntry } from "../types.js";
import { summarizeHome } from "./home-summary.js";

const now = new Date("2026-12-26T18:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

function guest(id: string, stamps: number, status: "active" | "closed" = "active"): AdminMember {
  const balance = { account_id: id, unit: "stamps", amount: stamps, reserved: 0, available: stamps, as_of: now.toISOString() };
  return {
    member: { member_id: id, status, joined_at: daysAgo(90), attributes: { name: id } },
    balance, balances: [balance], metrics: [], expiring_balances: []
  };
}

function visit(member: string, days: number, order = `${member}-${days}`): LedgerEntry {
  return { entry_id: `e-${order}`, member_id: member, operation: "accrual", amount: 1, unit: "stamps", occurred_at: daysAgo(days), order_id: order };
}

function snapshot(parts: Pick<AdminSnapshot, "members" | "ledger"> & Partial<Pick<AdminSnapshot, "issued_rewards">>) {
  return {
    issued_rewards: [],
    customer_data: { profiles: [] },
    program: {
      earning: { rate: { unit: "stamps" } },
      rewards: [{ reward_id: "roll", name: "Free half roll", cost: { amount: 8, unit: "stamps" } }]
    },
    ...parts
  } as unknown as AdminSnapshot;
}

describe("summarizeHome", () => {
  it("counts guests and return visits in the last 7 days against the 7 days before", () => {
    const summary = summarizeHome(snapshot({
      members: [guest("Ana", 2), guest("Ben", 1), guest("Cy", 1)],
      ledger: [visit("Ana", 1), visit("Ana", 9), visit("Ben", 2), visit("Cy", 10)]
    }), now);
    expect(summary.week).toEqual({ visits: 2, guests: 2, returning: 1, previousVisits: 2 });
  });

  it("does not count an order that was fully refunded, or a stamp-card reset", () => {
    const refund: LedgerEntry = { entry_id: "r", member_id: "Ana", operation: "adjustment", amount: -1, unit: "stamps", occurred_at: daysAgo(1), related_entry_id: "e-Ana-1" };
    const reset: LedgerEntry = { entry_id: "x", member_id: "Ben", operation: "adjustment", amount: -8, unit: "stamps", occurred_at: daysAgo(2) };
    const summary = summarizeHome(snapshot({
      members: [guest("Ana", 0), guest("Ben", 0)], ledger: [visit("Ana", 1), refund, visit("Ben", 2), reset]
    }), now);
    expect(summary.week.visits).toBe(1);
  });

  it("still counts a visit after its stamps expire", () => {
    const expired: LedgerEntry = { entry_id: "x", member_id: "Ana", operation: "expiration", amount: -1, unit: "stamps", occurred_at: daysAgo(0), related_entry_id: "e-Ana-1" };
    expect(summarizeHome(snapshot({ members: [guest("Ana", 0)], ledger: [visit("Ana", 1), expired] }), now).week.visits).toBe(1);
  });

  it("stays quick with thousands of guests", () => {
    const ids = Array.from({ length: 5_000 }, (_, index) => `guest-${index}`);
    const data = snapshot({ members: ids.map((id) => guest(id, 3)), ledger: ids.flatMap((id) => Array.from({ length: 10 }, (_, day) => visit(id, day * 3))) });
    const started = performance.now();
    summarizeHome(data, now);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("matches a refund to its order by order id", () => {
    const refund: LedgerEntry = { entry_id: "r", member_id: "Ana", operation: "reversal", amount: -1, unit: "stamps", occurred_at: daysAgo(1), order_id: "Ana-1" };
    expect(summarizeHome(snapshot({ members: [guest("Ana", 0)], ledger: [visit("Ana", 1), refund] }), now).week.visits).toBe(0);
  });

  it("lists guests one visit away, then quiet regulars, then unused rewards", () => {
    const summary = summarizeHome(snapshot({
      members: [guest("Ready", 0), guest("Close", 7), guest("Quiet", 3), guest("New", 1)],
      ledger: [visit("Ready", 3), visit("Close", 2), visit("Quiet", 30), visit("Quiet", 40), visit("Quiet", 50), visit("New", 1)],
      issued_rewards: [{ issued_reward_id: "i1", member_id: "Ready", reward_id: "roll", status: "issued", issued_at: daysAgo(3) }]
    }), now);
    expect(summary.attention.map(({ memberId, kind }) => [memberId, kind])).toEqual([
      ["Close", "one-away"], ["Quiet", "quiet"], ["Ready", "reward-ready"]
    ]);
    expect(summary.attention[1]).toMatchObject({ reason: "3 visits, then nothing for 30 days" });
    expect(summary.attention[0]).toMatchObject({ reason: "1 visit away from: Free half roll" });
    expect(summary.attention[2]).toMatchObject({ reason: "Free half roll earned, not used yet" });
    expect(summary.counts).toEqual({ quiet: 1, "one-away": 1, "reward-ready": 1 });
  });

  it("ignores expired rewards, used rewards, and closed accounts", () => {
    const reward = (id: string, status: "issued" | "redeemed", expires_at?: string) =>
      ({ issued_reward_id: id, member_id: "Ana", reward_id: "roll", status, issued_at: daysAgo(9), ...(expires_at ? { expires_at } : {}) });
    const summary = summarizeHome(snapshot({
      members: [guest("Ana", 1), guest("Gone", 7, "closed")], ledger: [visit("Ana", 1), visit("Gone", 1)],
      issued_rewards: [reward("a", "redeemed"), reward("b", "issued", daysAgo(1))]
    }), now);
    expect(summary.attention).toEqual([]);
  });

  it("uses a guest's usual earning to spot who is one visit away on points", () => {
    const points = (entry: LedgerEntry, amount: number): LedgerEntry => ({ ...entry, amount, unit: "points" });
    const member = guest("Pat", 90);
    const data = snapshot({
      members: [{ ...member, balance: { ...member.balance, unit: "points" }, balances: [] }],
      ledger: [points(visit("Pat", 2), 15), points(visit("Pat", 5), 15)]
    });
    data.program.earning.rate.unit = "points";
    data.program.rewards = [{ reward_id: "five", name: "$5 off", cost: { amount: 100, unit: "points" } }] as never;
    expect(summarizeHome(data, now).attention[0]).toMatchObject({ kind: "one-away", reason: "About 1 visit away from: $5 off" });
  });

  it("groups eight weeks into first and return visits, oldest first", () => {
    const { weeks } = summarizeHome(snapshot({
      members: [guest("Ana", 2)], ledger: [visit("Ana", 1), visit("Ana", 8), visit("Ana", 100)]
    }), now);
    expect(weeks).toHaveLength(8);
    expect(weeks.at(-1)).toMatchObject({ first: 0, returning: 1 });
    expect(weeks.at(-2)).toMatchObject({ first: 0, returning: 1 });
    expect(weeks[0]).toMatchObject({ first: 0, returning: 0 });
  });

  it("has nothing to report for an empty workspace", () => {
    const summary = summarizeHome(snapshot({ members: [], ledger: [] }), now);
    expect(summary.attention).toEqual([]);
    expect(summary.week).toEqual({ visits: 0, guests: 0, returning: 0, previousVisits: 0 });
  });
});
