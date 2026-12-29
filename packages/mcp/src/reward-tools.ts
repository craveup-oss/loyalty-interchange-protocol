import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const READ_ONLY = { readOnlyHint: true } as const;

export const addRewardDraftShape = {
  reward_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).max(128).optional()
    .describe("Optional unique ID (e.g. family-pack). Generated from name if omitted."),
  name: z.string().trim().min(1).max(255)
    .describe("Reward name guests will see (e.g. Family Pack)"),
  cost_amount: z.number().int().positive()
    .describe("Whole number of points, stamps, visits, or credits required"),
  cost_unit: z.enum(["points", "visits", "stamps", "credits"]).optional()
    .describe("Optional unit override; defaults to the program's primary earning unit"),
  effect_type: z.enum(["discount", "free_item"])
    .describe("Reward type: discount (amount off order) or free_item"),
  discount_amount_minor_units: z.number().int().positive().optional()
    .describe("Discount in minor units (e.g. 500 = $5.00). Required when effect_type is discount"),
  max_value_minor_units: z.number().int().positive().optional()
    .describe("Maximum free item value in minor units (e.g. 1500 = $15.00). Required when effect_type is free_item"),
  currency: z.string().regex(/^[A-Z]{3}$/)
    .describe("Three-letter ISO currency code matching the program (e.g. USD)"),
  description: z.string().trim().min(1).max(500).optional()
    .describe("Optional guest-facing description of the reward")
};
export type AddRewardDraftInput = z.infer<z.ZodObject<typeof addRewardDraftShape>>;

export interface RawRewardMoney {
  amount: number;
  currency: string;
}

export interface RawRewardFunding {
  party_id: string;
  party_type: string;
  share_bps: number;
}

export interface RawReward {
  reward_id: string;
  name?: string;
  description?: string;
  points_cost?: number;
  cost?: { unit: string; amount: number };
  effect?: {
    type: string;
    target?: string;
    amount?: RawRewardMoney;
    allocations?: Array<{ line_id?: string; amount: RawRewardMoney }>;
    product_ids?: string[];
    category_ids?: string[];
    max_quantity?: number;
    max_value?: RawRewardMoney;
    effect_type?: string;
  };
  funding?: RawRewardFunding[];
  available_from?: string;
  available_until?: string;
}

export interface RawProgram {
  name?: string;
  currency?: string;
  accounts?: Array<{ unit: string; is_primary?: boolean }>;
  tiers?: unknown[];
  visit_stamp_policy?: { unit: string };
  rewards?: RawReward[];
}

export interface ProgramValidationIssue {
  path: string;
  message: string;
}

export interface RewardDraftInfo {
  version: number;
  updated_at?: string;
  validation?: { ok: boolean; issues: ProgramValidationIssue[] };
  program?: RawProgram;
}

export interface RewardCatalogSnapshot {
  generated_at?: string;
  program?: { name: string };
  program_management?: {
    active_program?: unknown;
    draft?: RewardDraftInfo;
  };
}

export interface BuiltRewardDefinition {
  reward_id: string;
  name: string;
  description?: string;
  points_cost: number;
  cost: { unit: string; amount: number };
  effect:
    | { type: "discount"; target: "order"; amount: RawRewardMoney; allocations: Array<{ amount: RawRewardMoney }> }
    | { type: "free_item"; max_quantity: number; max_value: RawRewardMoney };
  funding: RawRewardFunding[];
}

export interface RewardDraftTarget {
  hasDraft: boolean;
  expectedDraftVersion: number;
  currency: string | undefined;
  primaryUnit: string;
  existingRewards: RawReward[];
  liveRewardIds: string[];
  draftRewardIds: string[];
  existingTierCount: number;
  validUnits: string[];
  draftIssue?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asProgram(value: unknown): RawProgram | undefined {
  return isRecord(value) ? (value as RawProgram) : undefined;
}

function readAccounts(program: RawProgram | undefined): { valid: boolean; accounts: Array<{ unit: string; is_primary?: boolean }> } {
  const raw = program?.accounts;
  if (raw === undefined) return { valid: true, accounts: [] };
  if (!Array.isArray(raw)) return { valid: false, accounts: [] };
  const accounts: Array<{ unit: string; is_primary?: boolean }> = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item["unit"] !== "string" || item["unit"].trim().length === 0) {
      return { valid: false, accounts: [] };
    }
    accounts.push({
      unit: item["unit"],
      ...(typeof item["is_primary"] === "boolean" ? { is_primary: item["is_primary"] } : {})
    });
  }
  return { valid: true, accounts };
}

function readRewards(program: RawProgram | undefined): { valid: boolean; rewards: RawReward[]; issue?: string } {
  const raw = program?.rewards;
  if (raw === undefined) return { valid: true, rewards: [] };
  if (!Array.isArray(raw)) return { valid: false, rewards: [], issue: "rewards must be an array" };
  const rewards: RawReward[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!isRecord(item) || typeof item["reward_id"] !== "string" || item["reward_id"].trim().length === 0) {
      return { valid: false, rewards: [], issue: `rewards[${index}] is missing a valid reward_id` };
    }
    rewards.push(item as unknown as RawReward);
  }
  return { valid: true, rewards };
}

function readValidationIssues(validation: RewardDraftInfo["validation"]): string {
  if (!validation || !Array.isArray(validation.issues)) return "unknown validation issue";
  return validation.issues
    .map((issue) => (isRecord(issue) ? `${String(issue["path"] ?? "/")} ${String(issue["message"] ?? "invalid")}` : "invalid"))
    .join("; ");
}

function primaryUnitOf(program: RawProgram | undefined): string {
  const { accounts } = readAccounts(program);
  const primary = accounts.find((account) => account.is_primary)?.unit;
  const visitUnit = isRecord(program?.visit_stamp_policy) && typeof program.visit_stamp_policy.unit === "string"
    ? program.visit_stamp_policy.unit
    : undefined;
  return primary ?? accounts[0]?.unit ?? visitUnit ?? "points";
}

function validUnitsOf(program: RawProgram | undefined): string[] {
  const { accounts } = readAccounts(program);
  if (accounts.length > 0) return [...new Set(accounts.map((account) => account.unit))];
  const visitUnit = isRecord(program?.visit_stamp_policy) && typeof program.visit_stamp_policy.unit === "string"
    ? program.visit_stamp_policy.unit
    : undefined;
  return [visitUnit ?? "points"];
}

function isMoney(value: unknown): value is RawRewardMoney {
  return (
    isRecord(value) &&
    typeof value["amount"] === "number" &&
    Number.isFinite(value["amount"]) &&
    typeof value["currency"] === "string" &&
    value["currency"].length > 0
  );
}

function formatMinorUnits(amount: number, currency: string): string {
  try {
    const digits = new Intl.NumberFormat("en-US", { style: "currency", currency })
      .resolvedOptions().maximumFractionDigits ?? 2;
    return new Intl.NumberFormat("en-US", { style: "currency", currency })
      .format(amount / 10 ** digits);
  } catch {
    return `${amount} ${currency}`;
  }
}

function rewardStatus(reward: RawReward, nowMs: number): string {
  const from = typeof reward.available_from === "string" ? Date.parse(reward.available_from) : Number.NaN;
  const until = typeof reward.available_until === "string" ? Date.parse(reward.available_until) : Number.NaN;
  if (Number.isFinite(from) && nowMs < from) return `scheduled (from ${reward.available_from})`;
  if (Number.isFinite(until) && nowMs > until) return `expired (ended ${reward.available_until})`;
  return "active";
}

function formatEffect(effect: RawReward["effect"]): string {
  if (!isRecord(effect) || typeof effect["type"] !== "string") return "unknown";
  if (effect.type === "discount" && isMoney(effect.amount)) {
    const target = typeof effect.target === "string" ? effect.target : "order";
    return `discount (${formatMinorUnits(effect.amount.amount, effect.amount.currency)} off ${target})`;
  }
  if (effect.type === "free_item" && isMoney(effect.max_value)) {
    const limits: string[] = [];
    if (typeof effect.max_quantity === "number") limits.push(`max qty ${effect.max_quantity}`);
    if (Array.isArray(effect.product_ids) && effect.product_ids.length > 0) {
      limits.push(`products: ${effect.product_ids.filter((id): id is string => typeof id === "string").join(", ")}`);
    }
    if (Array.isArray(effect.category_ids) && effect.category_ids.length > 0) {
      limits.push(`categories: ${effect.category_ids.filter((id): id is string => typeof id === "string").join(", ")}`);
    }
    return `free_item (up to ${formatMinorUnits(effect.max_value.amount, effect.max_value.currency)}${limits.length > 0 ? `; ${limits.join("; ")}` : ""})`;
  }
  if (effect.type === "custom") {
    return `custom (${typeof effect.effect_type === "string" ? effect.effect_type : "unspecified"})`;
  }
  return effect.type;
}

function formatRewardLine(reward: RawReward, defaultUnit: string, nowMs: number): string {
  const cost = isRecord(reward.cost) ? reward.cost : undefined;
  const costAmount = typeof cost?.["amount"] === "number"
    ? cost["amount"]
    : typeof reward.points_cost === "number"
      ? reward.points_cost
      : 0;
  const costUnit = typeof cost?.["unit"] === "string" ? cost["unit"] : defaultUnit;
  const label = typeof reward.name === "string" && reward.name.length > 0
    ? `${reward.name} (${reward.reward_id})`
    : reward.reward_id;
  const details = [
    `${costAmount} ${costUnit}`,
    formatEffect(reward.effect),
    `status: ${rewardStatus(reward, nowMs)}`
  ];
  const from = typeof reward.available_from === "string" ? reward.available_from : undefined;
  const until = typeof reward.available_until === "string" ? reward.available_until : undefined;
  if (from || until) {
    details.push(`window: ${from ?? "any"} to ${until ?? "any"}`);
  }
  if (Array.isArray(reward.funding) && reward.funding.length > 0) {
    const shares = reward.funding
      .filter((entry): entry is RawRewardFunding => isRecord(entry) && typeof entry["party_id"] === "string" && typeof entry["share_bps"] === "number")
      .map(({ party_id, share_bps }) => {
        const pct = share_bps / 100;
        return `${party_id} ${Number.isInteger(pct) ? pct : pct.toFixed(2)}%`;
      });
    if (shares.length > 0) details.push(`funding: ${shares.join(", ")}`);
  }
  const description = typeof reward.description === "string" && reward.description.length > 0
    ? ` — ${reward.description}`
    : "";
  return `- ${label}: ${details.join(" | ")}${description}`;
}

function diffRewards(live: RawReward[], draft: RawReward[]): { added: string[]; modified: string[]; removed: string[] } {
  const liveById = new Map(live.map((reward) => [reward.reward_id, reward]));
  const draftById = new Map(draft.map((reward) => [reward.reward_id, reward]));
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];

  for (const [id, reward] of draftById) {
    const existing = liveById.get(id);
    if (!existing) added.push(id);
    else if (JSON.stringify(existing) !== JSON.stringify(reward)) modified.push(id);
  }
  for (const id of liveById.keys()) {
    if (!draftById.has(id)) removed.push(id);
  }
  return { added, modified, removed };
}

/** Formats live rewards and any unpublished draft rewards (with diff) for operators and viewers. */
export function formatRewardCatalog(snapshot: RewardCatalogSnapshot, adminUrl: string): string {
  const activeProgram = asProgram(snapshot.program_management?.active_program);
  const draft = snapshot.program_management?.draft;
  const draftProgram = asProgram(draft?.program);
  const liveUnit = primaryUnitOf(activeProgram);
  const parsedLiveRewards = readRewards(activeProgram);
  const liveRewards = parsedLiveRewards.rewards;
  const parsedDraftRewards = draftProgram ? readRewards(draftProgram) : undefined;
  const draftAccounts = draftProgram ? readAccounts(draftProgram) : undefined;
  const nowMs = snapshot.generated_at ? Date.parse(snapshot.generated_at) : Date.now();
  const programName = (typeof activeProgram?.name === "string" ? activeProgram.name : undefined)
    ?? snapshot.program?.name
    ?? "Unknown program";
  const currency = typeof activeProgram?.currency === "string" ? ` (${activeProgram.currency})` : "";

  const lines: string[] = [
    `Workspace: ${adminUrl}`,
    `Live program: ${programName}${currency}`,
    `Primary unit: ${liveUnit}`,
    "",
    `Live rewards (${liveRewards.length}):`,
    ...(parsedLiveRewards.valid
      ? liveRewards.length === 0
        ? ["- No rewards configured."]
        : liveRewards.map((reward) => formatRewardLine(reward, liveUnit, nowMs))
      : [`- Could not read live rewards (${parsedLiveRewards.issue ?? "invalid structure"}).`])
  ];

  if (!draft) {
    lines.push("", "Unpublished draft: none");
  } else {
    const validation = draft.validation
      ? draft.validation.ok
        ? "valid"
        : `invalid (${readValidationIssues(draft.validation)})`
      : "not checked";
    lines.push(
      "",
      `Unpublished draft: version ${draft.version}${draft.updated_at ? ` (updated ${draft.updated_at})` : ""} — ${validation}`
    );
    if (!draftProgram) {
      lines.push("Draft program is invalid (expected an object). Fix or discard it in Admin Configure.");
    } else if (!parsedDraftRewards?.valid) {
      lines.push(`Draft rewards are invalid (${parsedDraftRewards?.issue ?? "invalid structure"}). Fix or discard the draft in Admin Configure.`);
    } else if (draftAccounts && !draftAccounts.valid) {
      lines.push("Draft accounts are invalid (expected an array of accounts with unit). Fix or discard the draft in Admin Configure.");
    } else {
      const draftUnit = primaryUnitOf(draftProgram);
      const draftRewards = parsedDraftRewards.rewards;
      const diff = diffRewards(liveRewards, draftRewards);
      const diffParts: string[] = [];
      if (diff.added.length > 0) diffParts.push(`Added in draft: ${diff.added.join(", ")}`);
      if (diff.modified.length > 0) diffParts.push(`Modified in draft: ${diff.modified.join(", ")}`);
      if (diff.removed.length > 0) diffParts.push(`Removed in draft: ${diff.removed.join(", ")}`);
      lines.push(diffParts.length > 0 ? diffParts.join("\n") : "Draft rewards match live catalog.");
      lines.push(
        `Draft rewards (${draftRewards.length}):`,
        ...(draftRewards.length === 0
          ? ["- No rewards configured in draft."]
          : draftRewards.map((reward) => formatRewardLine(reward, draftUnit, nowMs)))
      );
    }
  }

  lines.push(
    "",
    "Read-only. To add a reward without overwriting existing rewards, tiers, or policies, use lip_add_reward_draft. Publishing is always done by a person in Admin."
  );
  return lines.join("\n");
}

export function resolveRewardDraftTarget(snapshot: RewardCatalogSnapshot): RewardDraftTarget {
  const draft = snapshot.program_management?.draft;
  const draftProgram = asProgram(draft?.program);
  const activeProgram = asProgram(snapshot.program_management?.active_program);
  const target = draftProgram ?? activeProgram;
  const liveRewards = readRewards(activeProgram);
  const draftRewards = draftProgram ? readRewards(draftProgram) : { valid: true, rewards: [] };
  const targetAccounts = readAccounts(target);

  let draftIssue: string | undefined;
  if (draft && !draftProgram) {
    draftIssue = "draft program is not an object";
  } else if (draft && !draftRewards.valid) {
    draftIssue = draftRewards.issue ?? "draft rewards are invalid";
  } else if (draft && !targetAccounts.valid) {
    draftIssue = "draft accounts must be an array of accounts with unit";
  }

  return {
    hasDraft: Boolean(draft),
    expectedDraftVersion: draft?.version ?? 0,
    currency: typeof target?.currency === "string" ? target.currency : undefined,
    primaryUnit: primaryUnitOf(target),
    validUnits: validUnitsOf(target),
    existingRewards: draft ? draftRewards.rewards : liveRewards.rewards,
    liveRewardIds: liveRewards.rewards.map((reward) => reward.reward_id),
    draftRewardIds: draftRewards.rewards.map((reward) => reward.reward_id),
    existingTierCount: Array.isArray(target?.tiers) ? target.tiers.length : 0,
    ...(draftIssue ? { draftIssue } : {})
  };
}

export function slugifyRewardId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
  return slug.length > 0 ? slug : "reward";
}

export type BuildRewardResult =
  | { ok: true; reward: BuiltRewardDefinition }
  | { ok: false; message: string };

export function buildRewardDefinition(
  input: AddRewardDraftInput,
  target: RewardDraftTarget
): BuildRewardResult {
  if (target.draftIssue) {
    return {
      ok: false,
      message: `Not saved. The current draft is invalid (${target.draftIssue}). Fix or discard the draft in Admin Configure before adding a reward.`
    };
  }
  if (!Number.isInteger(input.cost_amount) || input.cost_amount <= 0) {
    return { ok: false, message: "Not saved. cost_amount must be a positive whole number." };
  }
  if (target.currency && input.currency !== target.currency) {
    return {
      ok: false,
      message: `Not saved. Currency ${input.currency} does not match the program currency (${target.currency}).`
    };
  }
  const costUnit = input.cost_unit ?? target.primaryUnit;
  if (!target.validUnits.includes(costUnit)) {
    return {
      ok: false,
      message: `Not saved. cost_unit "${costUnit}" is not configured on this program. Valid units: ${target.validUnits.join(", ")}.`
    };
  }
  const rewardId = input.reward_id ?? slugifyRewardId(input.name);
  const inDraft = target.draftRewardIds.includes(rewardId);
  const inLive = target.liveRewardIds.includes(rewardId);
  if (inDraft || inLive) {
    const scope = inDraft && inLive ? "live program and draft" : inDraft ? "draft" : "live program";
    return {
      ok: false,
      message: `Not saved. A reward with reward_id "${rewardId}" already exists in the ${scope}. Choose a different reward_id to add a new reward without overwriting it.`
    };
  }

  let effect: BuiltRewardDefinition["effect"];
  if (input.effect_type === "discount") {
    const amount = input.discount_amount_minor_units;
    if (!Number.isInteger(amount) || (amount as number) <= 0) {
      return {
        ok: false,
        message: "Not saved. discount_amount_minor_units must be a positive whole number when effect_type is \"discount\"."
      };
    }
    const money = { amount: amount as number, currency: input.currency };
    effect = { type: "discount", target: "order", amount: money, allocations: [{ amount: money }] };
  } else {
    const maxValue = input.max_value_minor_units;
    if (!Number.isInteger(maxValue) || (maxValue as number) <= 0) {
      return {
        ok: false,
        message: "Not saved. max_value_minor_units must be a positive whole number when effect_type is \"free_item\"."
      };
    }
    effect = {
      type: "free_item",
      max_quantity: 1,
      max_value: { amount: maxValue as number, currency: input.currency }
    };
  }

  return {
    ok: true,
    reward: {
      reward_id: rewardId,
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      points_cost: input.cost_amount,
      cost: { unit: costUnit, amount: input.cost_amount },
      effect,
      funding: [{ party_id: "brand", party_type: "brand", share_bps: 10_000 }]
    }
  };
}

export function formatAddedRewardResult(
  reward: BuiltRewardDefinition,
  response: { draft?: RewardDraftInfo },
  target: RewardDraftTarget,
  adminUrl: string
): string {
  const draftVersion = response.draft?.version;
  const validation = response.draft?.validation;
  const preservedRewards = target.existingRewards.length;
  const preservedTiers = target.existingTierCount;
  const preserved = [
    `${preservedRewards} existing ${preservedRewards === 1 ? "reward" : "rewards"}`,
    `${preservedTiers} ${preservedTiers === 1 ? "tier" : "tiers"}`,
    "program policies"
  ].join(", ");

  const lines = [
    `Added reward "${reward.name}" (${reward.reward_id}) to unpublished draft${draftVersion ? ` version ${draftVersion}` : ""}.`,
    `Cost: ${reward.cost.amount} ${reward.cost.unit} | Effect: ${formatEffect(reward.effect)}`,
    "Funding: 100% brand (default; adjust splits in Admin if needed).",
    `Preserved ${preserved}.`,
    validation === undefined
      ? "Draft validation: not returned by server."
      : validation.ok
        ? "Draft validation: valid."
        : `Draft validation issues to fix before publishing: ${readValidationIssues(validation)}`,
    "This change is NOT live, and this tool cannot publish it.",
    `Ask a person to review and publish it in Admin: ${adminUrl}`
  ];
  return lines.join("\n");
}

function textResult(body: string) {
  return { content: [{ type: "text" as const, text: body }] };
}

/** Registers read-only reward catalog inspection tool. Safe in read-only mode and with a viewer key. */
export function registerRewardReadTools(
  server: McpServer,
  listRewards: () => Promise<string>
): void {
  server.registerTool(
    "lip_list_rewards",
    {
      description:
        "List the live reward catalog and any unpublished draft rewards (with diff), including cost, effect, active/inactive status, limits, and funding. Read-only; works with a viewer key.",
      inputSchema: z.object({}),
      annotations: READ_ONLY
    },
    async () => textResult(await listRewards())
  );
}

/** Registers additive draft-only reward creation tool. Must be called below the read-only guard. */
export function registerRewardWriteTools(
  server: McpServer,
  addRewardDraft: (input: AddRewardDraftInput) => Promise<string>
): void {
  server.registerTool(
    "lip_add_reward_draft",
    {
      description:
        "Safely add a new reward to the unpublished program draft without overwriting existing rewards, tiers, or policies. Requires a tenant-wide operator key. Never publishes; a person reviews and publishes in Admin.",
      inputSchema: z.object(addRewardDraftShape),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input) => textResult(await addRewardDraft(input))
  );
}
