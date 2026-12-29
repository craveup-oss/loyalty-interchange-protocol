import { describe, expect, it } from "vitest";
import { LoyaltyEngine, type ProgramDefinition } from "@loyalty-interchange/reference";
import type { ManualAdjustmentRequest, OrderAdjustmentRequest } from "@loyalty-interchange/protocol";
import { MutableClock, makeContext, makeEnroll, makeHybridProgram, makeOrder, makeProgram, sequentialIds } from "../fixtures.js";

const MAX = Number.MAX_SAFE_INTEGER;
const outOfRange = expect.objectContaining({
  code: "invalid_state", status: 422,
  message: expect.stringMatching(/^This change would take the (points|stamps|credits) balance past the largest amount OpenRegulars can store\. Nothing was changed\.$/)
});

function withoutExpiration(): ProgramDefinition {
  const { point_expiration: _pointExpiration, ...program } = makeProgram();
  return program;
}

function setUp(program = makeProgram()) {
  const clock = new MutableClock();
  const engine = new LoyaltyEngine(program, { clock, ids: sequentialIds() });
  engine.enroll(makeEnroll());
  const adjustment = (id: string, amount: number, unit?: ManualAdjustmentRequest["unit"]): ManualAdjustmentRequest => ({
    context: makeContext(`manual-${id}`), member_id: "member-001", program_id: "demo-foodservice", adjustment_id: id,
    ...(unit ? { unit } : {}), amount, classification: "correction", reason: "Synthetic", qualifies_for_tier: false
  });
  const adjust = (id: string, amount: number, unit?: ManualAdjustmentRequest["unit"]) => engine.postManualAdjustment(adjustment(id, amount, unit));
  const accrual = (orderId: string) => ({ context: makeContext(`accrual-${orderId}`), member_id: "member-001", order: makeOrder({ order_id: orderId }) });
  const orderAdjustment = (id: string, orderId: string, type: "full_refund" | "correction", spend: number): OrderAdjustmentRequest => ({
    context: makeContext(`order-${id}`), member_id: "member-001", program_id: "demo-foodservice",
    adjustment: {
      adjustment_id: id, original_order_id: orderId, type, reason: "Synthetic", occurred_at: "2026-07-14T11:00:00.000Z",
      order_total_delta: { amount: spend, currency: "USD" }, eligible_spend_delta: { amount: spend, currency: "USD" }
    }
  });
  const redeem = () => {
    const { reservation } = engine.reserve({
      context: makeContext("reserve"), redemption_id: "redemption-1", member_id: "member-001", reward_id: "one-dollar-off",
      order: makeOrder({ order_id: "order-redeem" })
    });
    engine.capture({ context: makeContext("capture"), reservation_id: reservation.reservation_id, order_id: "order-redeem" });
    return reservation.reservation_id;
  };
  const reverse = (reservationId: string) => engine.reverse({ context: makeContext("reverse"), reservation_id: reservationId, reason: "Synthetic" });
  const balance = () => engine.inspectAdmin().members[0]!.balance.amount;
  /** Runs a change that must be refused and must leave nothing behind, twice: a refusal is not an idempotent answer. */
  const refused = (change: () => unknown) => {
    const before = engine.exportState();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let error: unknown;
      try { change(); } catch (caught) { error = caught; }
      expect(error).toEqual(outOfRange);
      expect(engine.exportState()).toEqual(before);
    }
  };
  return { clock, engine, adjustment, adjust, accrual, orderAdjustment, redeem, reverse, balance, refused };
}

describe("balances stay inside the safe integer range", () => {
  it("accepts a balance of exactly the largest and smallest safe integer", () => {
    const high = setUp();
    high.adjust("top", MAX);
    expect(high.balance()).toBe(MAX);
    const low = setUp();
    low.adjust("bottom", -MAX);
    expect(low.balance()).toBe(-MAX);
  });

  it("refuses a manual credit or debit past either end and changes nothing", () => {
    const { engine, adjust, adjustment, refused } = setUp();
    adjust("start", 1);
    const over = adjustment("over", MAX);
    refused(() => engine.postManualAdjustment(over));
    const unbounded = adjustment("unbounded", 1e300);
    refused(() => engine.postManualAdjustment(unbounded));
    const negative = adjustment("negative", -1e300);
    refused(() => engine.postManualAdjustment(negative));
    adjust("down", -MAX);
    const under = adjustment("under", -2);
    refused(() => engine.postManualAdjustment(under));
  });

  it("refuses an accrual when any one account would leave the range, before posting the others", () => {
    const { engine, adjust, accrual, refused } = setUp(makeHybridProgram());
    adjust("stamps", MAX, "stamps");
    const order = accrual("order-hybrid");
    refused(() => engine.postAccrual(order));
  });

  it("refuses a positive order correction past the end, before posting other accounts", () => {
    const { engine, adjust, orderAdjustment, refused } = setUp(makeHybridProgram());
    adjust("credits", MAX, "credits");
    const correction = orderAdjustment("correction", "order-unknown", "correction", 1_000);
    refused(() => engine.adjustOrder(correction));
  });

  it("refuses an order correction whose points cannot be represented, before posting other accounts", () => {
    const program = makeHybridProgram();
    program.accounts = [...program.accounts!].reverse();
    program.earn_rate = { points: 100, spend_minor_units: 1 };
    const { engine, orderAdjustment, refused } = setUp(program);
    const correction = orderAdjustment("huge", "order-unknown", "correction", MAX);
    refused(() => engine.adjustOrder(correction));
  });

  it.each([["with expiring points", makeProgram], ["without expiration", withoutExpiration]])(
    "always leaves room to give redeemed points back, %s", (_name, program) => {
      const { engine, adjust, adjustment, accrual, redeem, reverse, balance, refused } = setUp(program());
      adjust("top", MAX);
      const reservationId = redeem();
      expect(balance()).toBe(MAX - 100);
      const credit = adjustment("refill", 1);
      refused(() => engine.postManualAdjustment(credit));
      const order = accrual("order-refill");
      refused(() => engine.postAccrual(order));
      expect(reverse(reservationId).reservation.status).toBe("reversed");
      expect(balance()).toBe(MAX);
    }
  );

  it("frees the room again once the redemption is reversed", () => {
    const { adjust, redeem, reverse, balance } = setUp();
    adjust("top", MAX);
    reverse(redeem());
    adjust("down", -10);
    adjust("up", 10);
    expect(balance()).toBe(MAX);
  });

  it("refuses a refund atomically when the full clawback would leave the safe range", () => {
    const { engine, adjust, accrual, orderAdjustment, balance } = setUp();
    engine.postAccrual(accrual("order-refund"));
    adjust("spend", -110);
    adjust("bottom", -(MAX - 40));
    expect(() => engine.adjustOrder(orderAdjustment("refund", "order-refund", "full_refund", -1_100)))
      .toThrow(/balance|safe|limit/i);
    expect(balance()).toBe(-(MAX - 40));
  });

  it("keeps answering reads when points expire at the lowest balance", () => {
    const { clock, engine, adjust, accrual, balance } = setUp();
    adjust("bottom", -MAX);
    engine.postAccrual(accrual("order-expiring"));
    clock.advance(366 * 86_400);
    expect(balance()).toBe(-MAX);
  });

  it("refuses a reserve that would leave available below the safe range after expiring points lapse", () => {
    const { clock, engine, adjust } = setUp();
    const soon = new Date(clock.now().getTime() + 60_000).toISOString();
    adjust("bottom", -MAX);
    engine.postManualAdjustment({
      context: makeContext("expiring-max"), member_id: "member-001", program_id: "demo-foodservice",
      adjustment_id: "adj-expiring-max", amount: MAX, classification: "correction", reason: "Synthetic",
      qualifies_for_tier: false, expires_at: soon
    });
    engine.postManualAdjustment({
      context: makeContext("expiring-100"), member_id: "member-001", program_id: "demo-foodservice",
      adjustment_id: "adj-expiring-100", amount: 100, classification: "correction", reason: "Synthetic",
      qualifies_for_tier: false, expires_at: soon
    });
    expect(() => engine.reserve({
      context: makeContext("reserve-expiring"), redemption_id: "redemption-expiring", member_id: "member-001",
      reward_id: "one-dollar-off", order: makeOrder({ order_id: "order-expiring-reserve" })
    })).toThrow(/balance|safe|limit/i);
    clock.advance(61);
    expect(engine.inspectAdmin().members[0]!.balance).toMatchObject({ amount: -MAX, reserved: 0, available: -MAX });
  });

  it("refuses a debit that would push available balance below the safe range and keeps available exact", () => {
    const { engine, adjust } = setUp();
    adjust("start", 100);
    engine.reserve({
      context: makeContext("reserve"), redemption_id: "redemption-1", member_id: "member-001", reward_id: "one-dollar-off",
      order: makeOrder({ order_id: "order-redeem" })
    });
    adjust("down", -100);
    expect(() => adjust("bottom", -MAX)).toThrow(/balance|safe|limit/i);
    adjust("bottom-fit", -(MAX - 100));
    expect(engine.inspectAdmin().members[0]!.balance).toMatchObject({
      amount: -(MAX - 100),
      reserved: 100,
      available: -MAX
    });
  });
});
