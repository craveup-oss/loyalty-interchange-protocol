import { describe, expect, it } from "vitest";
import { LoyaltyEngine, type ProgramDefinition } from "@loyalty-interchange/reference";
import { MutableClock, makeContext, makeEnroll, makeOrder, makeStampProgram, sequentialIds } from "../fixtures.js";

const MAX = Number.MAX_SAFE_INTEGER;

/** The fixture card: one stamp per order, a reward every three stamps. */
function setUp(change: Partial<NonNullable<ProgramDefinition["visit_stamp_policy"]>> = {}) {
  const program = makeStampProgram();
  program.visit_stamp_policy = { ...program.visit_stamp_policy!, ...change };
  const clock = new MutableClock();
  const engine = new LoyaltyEngine(program, { clock, ids: sequentialIds() });
  engine.enroll(makeEnroll());
  let reads = 0;
  const account = () => engine.getAccount({ context: makeContext(`account-${reads += 1}`), member_id: "member-001", program_id: "demo-foodservice" });
  return {
    clock,
    engine,
    account,
    credit: (id: string, amount: number, expires_at?: string) => engine.postManualAdjustment({
      context: makeContext(`credit-${id}`), member_id: "member-001", program_id: "demo-foodservice", adjustment_id: id, amount,
      classification: "correction", reason: "Synthetic", qualifies_for_tier: false, ...(expires_at ? { expires_at } : {})
    }),
    pay: (id: string, key = `pay-${id}`) => engine.postAccrual({
      context: makeContext(key), member_id: "member-001", order: makeOrder({ order_id: id })
    }),
    refund: (id: string) => engine.adjustOrder({
      context: makeContext(`refund-${id}`), member_id: "member-001", program_id: "demo-foodservice",
      adjustment: {
        adjustment_id: `refund-${id}`, original_order_id: id, type: "full_refund", reason: "Synthetic", occurred_at: "2026-07-14T11:00:00.000Z",
        order_total_delta: { amount: -1_100, currency: "USD" }, eligible_spend_delta: { amount: -1_100, currency: "USD" }
      }
    }),
    stamps: () => account().balances[0]!.amount,
    rewards: () => engine.exportState().issued_rewards!.length
  };
}

describe("rewards issued by one order on a stamp card", () => {
  it.each([[2, 1, 0], [5, 2, 0], [9, 3, 1]])("issues every reward earned by %i stamps and one order", (before, rewards, left) => {
    const card = setUp();
    card.credit("start", before);
    card.pay("order-1");
    expect([card.rewards(), card.stamps()]).toEqual([rewards, left]);
  });

  it("issues exactly 100 when exactly 100 are earned", () => {
    const card = setUp();
    card.credit("start", 299);
    card.pay("order-1");
    expect([card.rewards(), card.stamps()]).toEqual([100, 0]);
  });

  it("keeps stamps past 100 rewards and continues from them on the next order", () => {
    const card = setUp();
    card.credit("start", 450);
    const first = card.pay("order-1");
    expect(first.balances[0]!.amount).toBe(151);
    expect([card.rewards(), card.stamps()]).toEqual([100, 151]);
    card.pay("order-2");
    expect([card.rewards(), card.stamps()]).toEqual([150, 2]);
  });

  it("answers a retry with the first result and issues nothing more", () => {
    const card = setUp();
    card.credit("start", 450);
    const first = card.pay("order-1");
    const { context: _context, ...result } = first;
    expect(card.pay("order-1")).toMatchObject(result);
    card.pay("order-1", "another-key");
    expect([card.rewards(), card.stamps()]).toEqual([100, 151]);
  });

  it("takes back only the order's own stamp on a refund, then continues", () => {
    const card = setUp();
    card.credit("start", 450);
    card.pay("order-1");
    card.refund("order-1");
    expect([card.rewards(), card.stamps()]).toEqual([100, 150]);
    card.pay("order-2");
    expect([card.rewards(), card.stamps()]).toEqual([150, 1]);
  });

  it("limits a card that does not reset, and catches up on the next order", () => {
    const card = setUp({ reset_on_issue: false, amount_per_order: 450 });
    card.pay("order-1");
    expect(card.rewards()).toBe(100);
    card.pay("order-2");
    expect(card.rewards()).toBe(200);
    card.pay("order-3");
    expect(card.rewards()).toBe(300);
    expect(card.stamps()).toBe(1_350);
  });

  it("finishes at the largest balance", () => {
    const card = setUp();
    card.credit("start", MAX - 1);
    card.pay("order-1");
    expect([card.rewards(), card.stamps()]).toEqual([100, MAX - 300]);
    card.pay("order-2");
    expect([card.rewards(), card.stamps()]).toEqual([200, MAX - 599]);
  });

  it("finishes when one order earns the largest amount on a card that does not reset", () => {
    const card = setUp({ reset_on_issue: false, amount_per_order: MAX });
    card.pay("order-1");
    expect([card.rewards(), card.stamps()]).toEqual([100, MAX]);
  });

  it("does not expire stamps that a reward already used", () => {
    const card = setUp();
    card.credit("start", 450, "2026-08-01T00:00:00.000Z");
    card.pay("order-1");
    card.clock.advance(60 * 86_400);
    // The 150 left from the credit expire; the order's own stamp does not.
    expect(card.stamps()).toBe(1);
  });
});
