import { describe, expect, it } from "vitest";
import {
  applyRewardFields,
  asEditableProgram,
  describeProgram,
  formatMoney,
  highestRedeemableCost,
  otherChanges,
  requiresEmptyWorkspace,
  rewardFields,
  toMinor,
  withStampThreshold,
  type EditableProgram
} from "./program-form.js";

const points: EditableProgram = {
  program_id: "demo",
  currency: "USD",
  accounts: [{ unit: "points", is_primary: true }],
  earn_rate: { points: 10, spend_minor_units: 100 },
  rewards: [{
    reward_id: "entree",
    name: "Free entree",
    description: "Up to $12",
    points_cost: 1_000,
    effect: { type: "free_item", category_ids: ["entrees"], max_quantity: 2, max_value: { amount: 1_200, currency: "USD" } },
    funding: [
      { party_type: "brand", party_id: "brand", share_bps: 7_000 },
      { party_type: "franchisee", party_id: "west", share_bps: 3_000 }
    ]
  }]
};
const stamps: EditableProgram = {
  ...points,
  accounts: [{ unit: "stamps", is_primary: true }],
  visit_stamp_policy: { unit: "stamps", amount_per_order: 1, threshold: 10, issue_reward_id: "coffee" },
  rewards: [{
    reward_id: "coffee",
    name: "Free coffee",
    points_cost: 10,
    cost: { unit: "stamps", amount: 10 },
    effect: { type: "free_item", max_quantity: 1, max_value: { amount: 600, currency: "USD" } },
    funding: points.rewards[0]!.funding
  }]
};

describe("program form", () => {
  it("describes programs in sentences", () => {
    expect(describeProgram(points)).toEqual([
      "Guests earn 10 points for every $1 spent.", "1,000 points buys: Free entree (free item worth up to $12)."
    ]);
    expect(describeProgram(stamps)).toEqual([
      "Guests earn 1 stamp per order.", "10 stamps earns: Free coffee (free item worth up to $6)."
    ]);
  });

  it("shows a reward's real value even when its name says otherwise", () => {
    const coffee = stamps.rewards[0]!;
    const inflated = { ...stamps, rewards: [{
      ...coffee, effect: { ...coffee.effect, max_value: { amount: 60_000, currency: "USD" } }
    }] };
    expect(describeProgram(inflated)[1]).toContain("worth up to $600");
    const unknown = { ...stamps, rewards: [{ ...coffee, effect: { type: "percent_off" } }] };
    expect(describeProgram(unknown)[1]).toContain("value not shown");
  });

  it("lists every changed setting the summary does not cover", () => {
    const reward = points.rewards[0]!;
    expect(otherChanges(points, points)).toEqual([]);
    expect(otherChanges(points, {
      ...points, tiers: [], earn_rate: { points: 99, spend_minor_units: 100 },
      rewards: [{ ...reward, funding: [reward.funding[0]!] }]
    })).toEqual(["Reward \"Free entree\": funding", "Settings changed: tiers"]);
    expect(otherChanges(points, { ...points, rewards: [] })).toEqual(["Reward removed: Free entree"]);
    expect(otherChanges(stamps, { ...stamps, earn_rate: { points: 5, spend_minor_units: 1 } }))
      .toEqual(["Settings changed: earn rate"]);
    expect(otherChanges({ ...points, tiers: [] }, points)).toEqual(["Settings removed: tiers"]);
  });

  it("keeps the stamp reward cost in step with the card length", () => {
    const changed = withStampThreshold(stamps, 8);
    expect(changed.visit_stamp_policy?.threshold).toBe(8);
    expect(changed.rewards[0]).toMatchObject({ points_cost: 8, cost: { amount: 8 } });
    expect(stamps.visit_stamp_policy?.threshold).toBe(10);
  });

  it("caps extra stamp rewards below the card length", () => {
    expect(highestRedeemableCost(stamps)).toBe(9);
    expect(highestRedeemableCost(points)).toBeUndefined();
  });

  it("edits a reward without losing funding or eligible categories", () => {
    const reward = points.rewards[0]!;
    const fields = rewardFields(reward, "USD")!;
    const edited = applyRewardFields(points, { ...fields, value: 15.5, description: "" }, reward);
    expect(edited).toMatchObject({
      reward_id: "entree",
      effect: { category_ids: ["entrees"], max_quantity: 2, max_value: { amount: 1_550 } },
      funding: reward.funding
    });
    expect(edited).not.toHaveProperty("description");
  });

  it("creates a discount with a unique id", () => {
    const created = applyRewardFields(points, {
      name: "Entree", description: "", cost: 50, type: "amount_off", value: 5
    });
    expect(created).toMatchObject({
      reward_id: "entree-2",
      effect: { type: "discount", amount: { amount: 500 }, allocations: [{ amount: { amount: 500 } }] }
    });
  });

  it("leaves split discounts to the advanced editor", () => {
    const money = { amount: 100, currency: "USD" };
    expect(rewardFields({
      ...points.rewards[0]!, effect: { type: "discount", amount: money, allocations: [{ amount: money }, { amount: money }] }
    }, "USD")).toBeUndefined();
  });

  it("flags unit and currency changes, and rejects non-programs", () => {
    expect(requiresEmptyWorkspace(points, stamps)).toBe(true);
    expect(requiresEmptyWorkspace(points, { ...points, currency: "CAD" })).toBe(true);
    expect(requiresEmptyWorkspace(points, { ...points, name: "New" })).toBe(false);
    expect(asEditableProgram({})).toBeUndefined();
  });

  it("handles currencies without cents", () => {
    expect(toMinor(5_000, "KRW")).toBe(5_000);
    expect(toMinor(5.5, "USD")).toBe(550);
    expect(formatMoney(550, "USD")).toBe("$5.50");
  });
});
