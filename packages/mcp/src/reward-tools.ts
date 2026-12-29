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
  existingTierCount: number;
}

function asProgram(value: unknown): RawProgram | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as RawProgram;
}

function primaryUnitOf(program: RawProgram | undefined): string {
  const primary = program?.accounts?.find((account) => account.is_primary)?.unit;
  return primary ?? program?.accounts?.[0]?.unit ?? program?.visit_stamp_policy?.unit ?? "points";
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
  const from = reward.available_from ? Date.parse(reward.available_from) : Number.NaN;
  const until = reward.available_until ? Date.parse(reward.available_until) : Number.NaN;
  if (Number.isFinite(from) && nowMs < from) return `scheduled (from ${reward.available_from})`;
  if (Number.isFinite(until) && nowMs > until) return `expired (ended ${reward.available_until})`;
  return "active";
}

function formatEffect(effect: RawReward["effect"]): string {
  if (!effect) return "unknown";
  if (effect.type === "discount" && effect.amount) {
    return `discount (${formatMinorUnits(effect.amount.amount, effect.amount.currency)} off ${effect.target ?? "order"})`;
  }
  if (effect.type === "free_item" && effect.max_value) {
    const limits: string[] = [];
    if (effect.max_quantity !== undefined) limits.push(`max qty ${effect.max_quantity}`);
    if (effect.product_ids?.length) limits.push(`products: ${effect.product_ids.join(", ")}`);
    if (effect.category_ids?.length) limits.push(`categories: ${effect.category_ids.join(", ")}`);
    return `free_item (up to ${formatMinorUnits(effect.max_value.amount, effect.max_value.currency)}${limits.length > 0 ? `; ${limits.join("; ")}` : ""})`;
  }
  if (effect.type === "custom") {
    return `custom (${effect.effect_type ?? "unspecified"})`;
  }
  return effect.type;
}

function formatRewardLine(reward: RawReward, defaultUnit: string, nowMs: number): string {
  const costAmount = reward.cost?.amount ?? reward.points_cost ?? 0;
  const costUnit = reward.cost?.unit ?? defaultUnit;
  const label = reward.name ? `${reward.name} (${reward.reward_id})` : reward.reward_id;
  const details = [
    `${costAmount} ${costUnit}`,
    formatEffect(reward.effect),
    `status: ${rewardStatus(reward, nowMs)}`
  ];
  if (reward.available_from || reward.available_until) {
    details.push(`window: ${reward.available_from ?? "any"} to ${reward.available_until ?? "any"}`);
  }
  if (reward.funding?.length) {
    const shares = reward.funding.map(({ party_id, share_bps }) => {
      const pct = share_bps / 100;
      return `${party_id} ${Number.isInteger(pct) ? pct : pct.toFixed(2)}%`;
    });
    details.push(`funding: ${shares.join(", ")}`);
  }
  const description = reward.description ? ` — ${reward.description}` : "";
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
  const draftUnit = primaryUnitOf(draftProgram ?? activeProgram);
  const liveRewards = Array.isArray(activeProgram?.rewards) ? activeProgram.rewards : [];
  const draftRewards = draftProgram && Array.isArray(draftProgram.rewards) ? draftProgram.rewards : undefined;
  const nowMs = snapshot.generated_at ? Date.parse(snapshot.generated_at) : Date.now();
  const programName = activeProgram?.name ?? snapshot.program?.name ?? "Unknown program";
  const currency = activeProgram?.currency ? ` (${activeProgram.currency})` : "";

  const lines: string[] = [
    `Workspace: ${adminUrl}`,
    `Live program: ${programName}${currency}`,
    `Primary unit: ${liveUnit}`,
    "",
    `Live rewards (${liveRewards.length}):`,
    ...(liveRewards.length === 0
      ? ["- No rewards configured."]
      : liveRewards.map((reward) => formatRewardLine(reward, liveUnit, nowMs)))
  ];

  if (!draft) {
    lines.push("", "Unpublished draft: none");
  } else {
    const validation = draft.validation
      ? draft.validation.ok
        ? "valid"
        : `invalid (${draft.validation.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")})`
      : "not checked";
    lines.push(
      "",
      `Unpublished draft: version ${draft.version}${draft.updated_at ? ` (updated ${draft.updated_at})` : ""} — ${validation}`
    );
    if (draftRewards) {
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
  return {
    hasDraft: Boolean(draft),
    expectedDraftVersion: draft?.version ?? 0,
    currency: target?.currency,
    primaryUnit: primaryUnitOf(target),
    existingRewards: Array.isArray(target?.rewards) ? target.rewards : [],
    existingTierCount: Array.isArray(target?.tiers) ? target.tiers.length : 0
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
  if (!Number.isInteger(input.cost_amount) || input.cost_amount <= 0) {
    return { ok: false, message: "Not saved. cost_amount must be a positive whole number." };
  }
  if (target.currency && input.currency !== target.currency) {
    return {
      ok: false,
      message: `Not saved. Currency ${input.currency} does not match the program currency (${target.currency}).`
    };
  }
  const rewardId = input.reward_id ?? slugifyRewardId(input.name);
  const scope = target.hasDraft ? "draft" : "live program";
  if (target.existingRewards.some((reward) => reward.reward_id === rewardId)) {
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
      cost: { unit: input.cost_unit ?? target.primaryUnit, amount: input.cost_amount },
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
    `Preserved ${preserved}.`,
    validation && !validation.ok
      ? `Draft validation issues to fix before publishing: ${validation.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`
      : "Draft validation: valid.",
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
