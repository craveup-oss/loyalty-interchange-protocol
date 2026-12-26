/** Reads and edits program definitions in the terms a restaurant uses. */

export interface ProgramReward {
  reward_id: string;
  name?: string;
  description?: string;
  points_cost: number;
  cost?: { unit: string; amount: number };
  effect: {
    type: string;
    amount?: { amount: number; currency: string };
    allocations?: Array<{ amount: { amount: number; currency: string } }>;
    max_value?: { amount: number; currency: string };
    [key: string]: unknown;
  };
  funding: Array<{ party_type: string; party_id: string; share_bps: number }>;
  [key: string]: unknown;
}

export interface EditableProgram {
  program_id: string;
  name?: string;
  currency: string;
  accounts?: Array<{ unit: string; is_primary: boolean }>;
  earn_rate: { points: number; spend_minor_units: number };
  visit_stamp_policy?: { unit: string; amount_per_order: number; threshold: number; issue_reward_id: string };
  wallet_credit_policy?: { earn_bps: number };
  rewards: ProgramReward[];
  [key: string]: unknown;
}

export interface RewardFields {
  name: string;
  description: string;
  cost: number;
  type: "amount_off" | "free_item";
  value: number;
}

export function asEditableProgram(value: unknown): EditableProgram | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<EditableProgram>;
  return typeof candidate.currency === "string" &&
    typeof candidate.earn_rate?.points === "number" &&
    Array.isArray(candidate.rewards)
    ? candidate as EditableProgram
    : undefined;
}

function minorUnits(currency: string): number {
  const digits = new Intl.NumberFormat("en-US", { style: "currency", currency })
    .resolvedOptions().maximumFractionDigits ?? 2;
  return 10 ** digits;
}

export function toMinor(amount: number, currency: string): number {
  return Math.round(amount * minorUnits(currency));
}

export function toMajor(amount: number, currency: string): number {
  return amount / minorUnits(currency);
}

export function currencyStep(currency: string): number {
  return 1 / minorUnits(currency);
}

export function formatMoney(amount: number, currency: string): string {
  const major = toMajor(amount, currency);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    ...(Number.isInteger(major) ? { minimumFractionDigits: 0 } : {})
  }).format(major);
}

export function primaryUnit(program: EditableProgram): string {
  return program.accounts?.find((account) => account.is_primary)?.unit ?? "points";
}

export function rewardCost(reward: ProgramReward): number {
  return reward.cost?.amount ?? reward.points_cost;
}

export function counted(amount: number, unit: string): string {
  return `${amount.toLocaleString("en-US")} ${amount === 1 ? unit.replace(/s$/, "") : unit}`;
}

/** States the money at stake; a reward's name is free text and proves nothing. */
function rewardValue({ effect }: ProgramReward, currency: string): string {
  if (effect.type === "discount" && effect.amount) return `${formatMoney(effect.amount.amount, currency)} off`;
  if (effect.type === "free_item" && effect.max_value) {
    return `free item worth up to ${formatMoney(effect.max_value.amount, currency)}`;
  }
  return `${effect.type.replaceAll("_", " ")}, value not shown`;
}

function stable(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)))
      : item) ?? "";
}

function changedKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => stable(before[key]) !== stable(after[key]));
}

const rewardFieldsInSummary = new Set(["name", "points_cost", "cost"]);

/** Names every change that describeProgram does not already put into words. */
export function otherChanges(live: EditableProgram, draft: EditableProgram): string[] {
  const summarized = new Set(["name", "currency", "rewards"]);
  // The summary states the spend rate only when neither policy replaces it.
  if (!draft.visit_stamp_policy && !draft.wallet_credit_policy) summarized.add("earn_rate");
  const label = (reward: ProgramReward) => reward.name ?? reward.reward_id;
  const changed = changedKeys(live, draft).filter((key) => !summarized.has(key));
  const settings = (title: string, matches: (key: string) => boolean) => {
    const names = changed.filter(matches).map((key) => key.replaceAll("_", " "));
    return names.length > 0 ? [`${title}: ${names.join(", ")}`] : [];
  };
  const liveRewards = new Map(live.rewards.map((reward) => [reward.reward_id, reward]));
  const kept = new Set(draft.rewards.map(({ reward_id }) => reward_id));
  return [
    ...draft.rewards.flatMap((reward) => {
      const before = liveRewards.get(reward.reward_id);
      if (!before) return [`New reward: ${label(reward)}`];
      const keys = changedKeys(before, reward).filter((key) => !rewardFieldsInSummary.has(key));
      return keys.length > 0
        ? [`Reward "${label(reward)}": ${keys.join(", ").replaceAll("_", " ")}`]
        : [];
    }),
    ...live.rewards.filter(({ reward_id }) => !kept.has(reward_id)).map((reward) => `Reward removed: ${label(reward)}`),
    ...settings("Settings changed", (key) => key in draft),
    ...settings("Settings removed", (key) => !(key in draft))
  ];
}

/** One sentence per rule, so a person can approve a program without reading JSON. */
export function describeProgram(program: EditableProgram): string[] {
  const unit = primaryUnit(program);
  const policy = program.visit_stamp_policy;
  const rules = policy
    ? [`Guests earn ${counted(policy.amount_per_order, policy.unit)} per order.`]
    : program.wallet_credit_policy
      ? [`Guests earn ${program.wallet_credit_policy.earn_bps / 100}% back as credit.`]
      : [`Guests earn ${counted(program.earn_rate.points, unit)} for every ${formatMoney(program.earn_rate.spend_minor_units, program.currency)} spent.`];
  return [
    ...rules,
    ...program.rewards.map((reward) => {
      const name = `${reward.name ?? reward.reward_id} (${rewardValue(reward, program.currency)})`;
      return policy?.issue_reward_id === reward.reward_id
        ? `${counted(policy.threshold, policy.unit)} earns: ${name}.`
        : `${counted(rewardCost(reward), reward.cost?.unit ?? unit)} buys: ${name}.`;
    })
  ];
}

/** Balances cannot be converted, so these changes need an empty guest list. */
export function requiresEmptyWorkspace(live: EditableProgram, draft: EditableProgram): boolean {
  return live.currency !== draft.currency || primaryUnit(live) !== primaryUnit(draft);
}

/** A stamp card resets when full, so no balance ever reaches its full length. */
export function highestRedeemableCost(program: EditableProgram): number | undefined {
  const policy = program.visit_stamp_policy;
  return policy && policy.unit === primaryUnit(program) ? Math.max(0, policy.threshold - 1) : undefined;
}

export function withEarnRate(program: EditableProgram, points: number, spendMinorUnits: number): EditableProgram {
  return { ...program, earn_rate: { points, spend_minor_units: spendMinorUnits } };
}

export function withStampThreshold(program: EditableProgram, threshold: number): EditableProgram {
  const policy = program.visit_stamp_policy;
  if (!policy) return program;
  return {
    ...program,
    visit_stamp_policy: { ...policy, threshold },
    rewards: program.rewards.map((reward) => reward.reward_id === policy.issue_reward_id
      ? { ...reward, points_cost: threshold, cost: { unit: policy.unit, amount: threshold } }
      : reward)
  };
}

export function rewardFields(reward: ProgramReward, currency: string): RewardFields | undefined {
  const { effect } = reward;
  // Split or custom effects carry detail this form would lose.
  if (effect.type === "discount" ? effect.allocations?.length !== 1 : effect.type !== "free_item") {
    return undefined;
  }
  const value = effect.type === "discount" ? effect.amount : effect.max_value;
  return {
    name: reward.name ?? reward.reward_id,
    description: reward.description ?? "",
    cost: rewardCost(reward),
    type: effect.type === "discount" ? "amount_off" : "free_item",
    value: toMajor(value?.amount ?? 0, currency)
  };
}

function rewardId(name: string, taken: ReadonlySet<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "reward";
  let candidate = base;
  for (let suffix = 2; taken.has(candidate); suffix += 1) candidate = `${base}-${suffix}`;
  return candidate;
}

export function applyRewardFields(
  program: EditableProgram,
  fields: RewardFields,
  existing?: ProgramReward
): ProgramReward {
  const unit = existing?.cost?.unit ?? primaryUnit(program);
  const value = { amount: toMinor(fields.value, program.currency), currency: program.currency };
  const previous = existing?.effect;
  const effect: ProgramReward["effect"] = fields.type === "amount_off"
    ? {
        ...(previous?.type === "discount" ? previous : { target: "order" }),
        type: "discount",
        amount: value,
        allocations: [{ ...(previous?.type === "discount" ? previous.allocations?.[0] : {}), amount: value }]
      }
    : {
        ...(previous?.type === "free_item" ? previous : { max_quantity: 1 }),
        type: "free_item",
        max_value: value
      };
  const { description: _description, ...rest } = existing ?? {
    reward_id: rewardId(fields.name, new Set(program.rewards.map((reward) => reward.reward_id))),
    funding: [{ party_type: "brand", party_id: "brand", share_bps: 10_000 }]
  };
  return {
    ...rest as Omit<ProgramReward, "points_cost" | "effect">,
    name: fields.name.trim(),
    ...(fields.description.trim() ? { description: fields.description.trim() } : {}),
    points_cost: fields.cost,
    cost: { unit, amount: fields.cost },
    effect
  } as ProgramReward;
}
