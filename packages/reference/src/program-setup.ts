import type { FoodserviceOrder, RequestContext } from "@loyalty-interchange/protocol";
import type { ProgramDefinition } from "./config.js";
import { LoyaltyEngine } from "./engine.js";
import { EngineError } from "./errors.js";

/** The plain-language answers a restaurant gives instead of writing program JSON. */
export interface ProgramSetupAnswers {
  restaurant_name: string;
  currency: string;
  model: "points" | "stamps";
  /** Points earned per whole currency unit. Required for points. */
  points_per_currency_unit?: number;
  /** Points or stamps needed for the first reward. */
  reward_threshold: number;
  reward: {
    name: string;
    type: "amount_off" | "free_item";
    /** Discount amount, or the maximum value of the free item. */
    value_minor_units: number;
  };
  /** Typical order total, used only for the simulated test order. */
  typical_order_minor_units: number;
}

export interface ProgramSimulationStep {
  id: "first_order" | "reward_ready" | "redeemed" | "refunded";
  title: string;
  detail: string;
  balance: number;
}

export interface ProgramSimulation {
  unit: "points" | "stamps";
  orders_to_reward: number;
  steps: ProgramSimulationStep[];
}

const SIMULATED_ORDER_LIMIT = 500;
const SIMULATED_MEMBER = "simulated-guest";
const FIRST_REWARD_ID = "first-reward";

export function currencyMinorUnits(currency: string): number {
  const digits = new Intl.NumberFormat("en-US", { style: "currency", currency })
    .resolvedOptions().maximumFractionDigits ?? 2;
  return 10 ** digits;
}

function invalid(message: string): never {
  throw new EngineError("validation_failed", message, 422);
}

function text(value: unknown, field: string, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0) invalid(`${field} is required`);
  const trimmed = value.trim();
  if (trimmed.length > maximum) invalid(`${field} must be ${maximum} characters or fewer`);
  return trimmed;
}

function wholeNumber(value: unknown, field: string, maximum: number): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    invalid(`${field} must be a whole number between 1 and ${maximum}`);
  }
  return value as number;
}

export function parseProgramSetupAnswers(input: unknown): ProgramSetupAnswers {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("answers must be an object");
  const values = input as Record<string, unknown>;
  const reward = values["reward"];
  if (!reward || typeof reward !== "object" || Array.isArray(reward)) invalid("reward is required");
  const rewardValues = reward as Record<string, unknown>;
  const model = values["model"];
  if (model !== "points" && model !== "stamps") invalid("model must be points or stamps");
  const rewardType = rewardValues["type"];
  if (rewardType !== "amount_off" && rewardType !== "free_item") {
    invalid("reward.type must be amount_off or free_item");
  }
  const currency = text(values["currency"], "currency", 3);
  if (!/^[A-Z]{3}$/.test(currency)) invalid("currency must be a three-letter ISO code");
  return {
    restaurant_name: text(values["restaurant_name"], "restaurant_name", 120),
    currency,
    model,
    ...(model === "points"
      ? {
          points_per_currency_unit: wholeNumber(
            values["points_per_currency_unit"], "points_per_currency_unit", 1_000
          )
        }
      : {}),
    reward_threshold: wholeNumber(
      values["reward_threshold"], "reward_threshold", model === "stamps" ? 100 : 1_000_000
    ),
    reward: {
      name: text(rewardValues["name"], "reward.name", 120),
      type: rewardType,
      value_minor_units: wholeNumber(
        rewardValues["value_minor_units"], "reward.value_minor_units", 100_000_000
      )
    },
    typical_order_minor_units: wholeNumber(
      values["typical_order_minor_units"], "typical_order_minor_units", 100_000_000
    )
  };
}

export function buildProgramFromSetup(
  answers: ProgramSetupAnswers,
  programId: string
): ProgramDefinition {
  const { currency, model, reward, reward_threshold: threshold } = answers;
  const value = { amount: reward.value_minor_units, currency };
  return {
    program_id: programId,
    name: `${answers.restaurant_name} Rewards`,
    currency,
    accounts: [{ unit: model, unit_label: model, is_primary: true }],
    earn_rate: model === "points"
      ? {
          points: answers.points_per_currency_unit ?? 1,
          spend_minor_units: currencyMinorUnits(currency)
        }
      : { points: 1, spend_minor_units: 1 },
    ...(model === "stamps"
      ? {
          visit_stamp_policy: {
            unit: "stamps" as const,
            amount_per_order: 1,
            threshold,
            reset_on_issue: true,
            issue_reward_id: FIRST_REWARD_ID
          }
        }
      : {}),
    evaluation_ttl_seconds: 300,
    reservation_ttl_seconds: 120,
    rewards: [{
      reward_id: FIRST_REWARD_ID,
      name: reward.name,
      points_cost: threshold,
      cost: { unit: model, amount: threshold },
      effect: reward.type === "amount_off"
        ? { type: "discount", target: "order", amount: value, allocations: [{ amount: value }] }
        : { type: "free_item", max_quantity: 1, max_value: value },
      funding: [{ party_id: "brand", party_type: "brand", share_bps: 10_000 }]
    }],
    metadata: { program_model: model === "stamps" ? "visits" : "points" }
  };
}

function simulatedOrder(programId: string, id: string, total: number, currency: string): FoodserviceOrder {
  const now = new Date().toISOString();
  const money = (amount: number) => ({ amount, currency });
  return {
    order_id: id,
    scope: {
      program_id: programId,
      brand_id: "simulated-brand",
      merchant_id: "simulated-merchant",
      location_id: "simulated-location"
    },
    member_id: SIMULATED_MEMBER,
    channel: "counter",
    status: "paid",
    business_date: now.slice(0, 10),
    placed_at: now,
    closed_at: now,
    lines: [{
      line_id: `${id}-line`,
      kind: "item",
      product_id: "simulated-item",
      name: "Test item",
      quantity: 1,
      unit_price: money(total),
      subtotal: money(total),
      discount: money(0),
      tax: money(0),
      loyalty_eligible: true
    }],
    totals: {
      subtotal: money(total),
      discount: money(0),
      tax: money(0),
      tip: money(0),
      service_charge: money(0),
      total: money(total)
    },
    tenders: [{ tender_id: `${id}-tender`, type: "card", amount: money(total) }]
  };
}

/**
 * Runs earn, redeem, and refund through the real engine in memory. Nothing is
 * stored, so a restaurant can check the rules before any guest sees them.
 */
export function simulateProgramSetup(answers: ProgramSetupAnswers): ProgramSimulation {
  const program = buildProgramFromSetup(answers, "setup-simulation");
  const engine = new LoyaltyEngine(program);
  const unit = answers.model;
  const total = answers.typical_order_minor_units;
  const context = (key: string): RequestContext => ({
    protocol_version: "1.0",
    profile: "foodservice/1.0",
    request_id: key,
    idempotency_key: key,
    occurred_at: new Date().toISOString(),
    source: { system: "lip-setup-simulation" }
  });
  let reads = 0;
  const balance = (): number => engine.getAccount({
    context: context(`simulated-account-${reads += 1}`),
    member_id: SIMULATED_MEMBER,
    program_id: program.program_id
  }).balances.find((candidate) => candidate.unit === unit)?.amount ?? 0;
  const order = (id: string): FoodserviceOrder =>
    simulatedOrder(program.program_id, id, total, program.currency);
  const pay = (id: string): void => {
    engine.postAccrual({ context: context(`${id}-accrue`), member_id: SIMULATED_MEMBER, order: order(id) });
  };
  const money = (amount: number): string => new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: program.currency
  }).format(amount / currencyMinorUnits(program.currency));
  const count = (amount: number): string =>
    `${amount.toLocaleString("en-US")} ${amount === 1 ? unit.slice(0, -1) : unit}`;

  engine.enroll({
    context: context("simulated-enroll"),
    program_id: program.program_id,
    member_id: SIMULATED_MEMBER,
    identity: { type: "external", value: SIMULATED_MEMBER, issuer: "lip-setup-simulation" }
  });
  pay("order-1");
  const earned = balance();
  const perOrder = unit === "stamps" ? 1 : earned;
  if (perOrder < 1) invalid("A typical order earns nothing. Raise the earn rate or the typical order total");
  const ordersToReward = Math.ceil(answers.reward_threshold / perOrder);
  if (ordersToReward > SIMULATED_ORDER_LIMIT) {
    invalid(`A guest would need ${ordersToReward.toLocaleString("en-US")} orders to earn this reward. Lower the reward threshold or raise the earn rate`);
  }
  for (let index = 2; index <= ordersToReward; index += 1) pay(`order-${index}`);
  const readyBalance = balance();

  const issued = unit === "stamps"
    ? engine.listIssuedRewards({
        context: context("simulated-issued"),
        program_id: program.program_id,
        member_id: SIMULATED_MEMBER
      }).issued_rewards[0]
    : undefined;
  const rewardOrder = order("reward-order");
  const { reservation } = engine.reserve({
    context: context("simulated-reserve"),
    redemption_id: "simulated-redemption",
    member_id: SIMULATED_MEMBER,
    reward_id: FIRST_REWARD_ID,
    ...(issued ? { issued_reward_id: issued.issued_reward_id } : {}),
    order: rewardOrder
  });
  engine.capture({
    context: context("simulated-capture"),
    reservation_id: reservation.reservation_id,
    order_id: rewardOrder.order_id
  });
  const redeemedBalance = balance();

  pay("refund-order");
  const beforeRefund = balance();
  engine.adjustOrder({
    context: context("simulated-refund"),
    member_id: SIMULATED_MEMBER,
    program_id: program.program_id,
    adjustment: {
      adjustment_id: "simulated-refund",
      original_order_id: "refund-order",
      type: "full_refund",
      reason: "Simulated refund",
      occurred_at: new Date().toISOString(),
      order_total_delta: { amount: -total, currency: program.currency },
      eligible_spend_delta: { amount: -total, currency: program.currency }
    }
  });

  return {
    unit,
    orders_to_reward: ordersToReward,
    steps: [
      {
        id: "first_order",
        title: `Guest pays ${money(total)}`,
        detail: `Earns ${count(perOrder)}`,
        balance: earned
      },
      {
        id: "reward_ready",
        title: `After ${ordersToReward.toLocaleString("en-US")} ${ordersToReward === 1 ? "order" : "orders"}`,
        detail: unit === "stamps"
          ? `${answers.reward.name} is ready and the card starts over`
          : `${answers.reward.name} is ready`,
        balance: readyBalance
      },
      {
        id: "redeemed",
        title: "Guest uses the reward",
        detail: `${answers.reward.name} redeemed`,
        balance: redeemedBalance
      },
      {
        id: "refunded",
        title: "A later order is refunded",
        detail: `${count(beforeRefund - balance())} from that order taken back`,
        balance: balance()
      }
    ]
  };
}
