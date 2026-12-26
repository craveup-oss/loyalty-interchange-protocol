import { describe, expect, it } from "vitest";
import {
  LoyaltyEngine,
  buildProgramFromSetup,
  parseProgramSetupAnswers,
  simulateProgramSetup,
  type ProgramSetupAnswers
} from "@loyalty-interchange/reference";

const coffee: ProgramSetupAnswers = {
  restaurant_name: "Corner Coffee",
  currency: "USD",
  model: "stamps",
  reward_threshold: 10,
  reward: { name: "Free coffee", type: "free_item", value_minor_units: 600 },
  typical_order_minor_units: 550
};
const bowls: ProgramSetupAnswers = {
  restaurant_name: "Bowl House",
  currency: "USD",
  model: "points",
  points_per_currency_unit: 1,
  reward_threshold: 100,
  reward: { name: "$10 off", type: "amount_off", value_minor_units: 1_000 },
  typical_order_minor_units: 1_500
};

describe("program setup", () => {
  it("builds a buy-ten-get-one stamp card the engine accepts", () => {
    const program = buildProgramFromSetup(coffee, "corner");
    expect(new LoyaltyEngine(program).getProgramDefinition()).toMatchObject({
      name: "Corner Coffee Rewards",
      visit_stamp_policy: { amount_per_order: 1, threshold: 10, issue_reward_id: "first-reward" }
    });
  });

  it("simulates stamps through reward, redemption, and refund", () => {
    const result = simulateProgramSetup(coffee);
    expect(result.orders_to_reward).toBe(10);
    expect(result.steps.map(({ id, balance }) => [id, balance])).toEqual([
      ["first_order", 1], ["reward_ready", 0], ["redeemed", 0], ["refunded", 0]
    ]);
    expect(result.steps[3]?.detail).toBe("1 stamp from that order taken back");
  });

  it("simulates points, including the cost of the reward", () => {
    const result = simulateProgramSetup(bowls);
    expect(result.orders_to_reward).toBe(7);
    expect(result.steps.map(({ balance }) => balance)).toEqual([15, 105, 5, 5]);
  });

  it("handles a one-stamp reward and currencies without minor units", () => {
    expect(simulateProgramSetup({ ...coffee, reward_threshold: 1 }).orders_to_reward).toBe(1);
    const won = simulateProgramSetup({
      ...bowls, currency: "KRW", reward_threshold: 12_000, typical_order_minor_units: 12_000,
      reward: { name: "Discount", type: "amount_off", value_minor_units: 1_000 }
    });
    expect(won.orders_to_reward).toBe(1);
    expect(won.steps[0]?.title).toContain("12,000");
  });

  it("explains unreachable rewards instead of running forever", () => {
    expect(() => simulateProgramSetup({ ...bowls, reward_threshold: 1_000_000 }))
      .toThrow(/would need 66,667 orders/);
    expect(() => simulateProgramSetup({ ...bowls, typical_order_minor_units: 10 }))
      .toThrow(/earns nothing/);
  });

  it.each([
    [undefined, /must be an object/],
    [{ ...coffee, restaurant_name: " " }, /restaurant_name is required/],
    [{ ...coffee, model: "visits" }, /model must be/],
    [{ ...coffee, currency: "usd" }, /three-letter/],
    [{ ...coffee, reward: undefined }, /reward is required/],
    [{ ...coffee, reward: { ...coffee.reward, type: "custom" } }, /reward.type/],
    [{ ...coffee, reward_threshold: 0 }, /reward_threshold/],
    [{ ...bowls, points_per_currency_unit: 1.5 }, /points_per_currency_unit/]
  ])("rejects unusable answers %#", (input, message) => {
    expect(() => parseProgramSetupAnswers(input)).toThrow(message);
  });
});
