import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { amountOf, refusedContacts, type RefusedContacts } from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, firstNameOf, guestText, inert, type GuestRefs } from "./guest-text.js";
import { plainText } from "./plain-text.js";

const WHERE_RESULTS_GO = "Results go to the AI app you use and to whoever runs it.";
const MAX_CAMPAIGNS_SHOWN = 50;
const MAX_SEGMENTS_SHOWN = 50;
const MAX_PREVIEW_SAMPLE = 25;
const MAX_RULE_KEYS_SHOWN = 10;

const CAMPAIGN_STATUSES = ["draft", "active", "paused", "scheduled", "completed", "expired"] as const;
const SEGMENT_MEMBER_STATUSES = ["active", "suspended", "closed"] as const;

const MAX_TEXT_LENGTH = 80;

// Flatten without truncating so member-ID redaction completes before the 80-character cap.
const flatten = (value: string): string =>
  plainText(value)
    .replace(/\p{Pd}/gu, "-")
    .replace(/</g, "‹")
    .replace(/>/g, "›");

const truncateText = (value: string): string => {
  const characters = [...value];
  return characters.length > MAX_TEXT_LENGTH
    ? `${characters.slice(0, MAX_TEXT_LENGTH).join("")}…`
    : value;
};

const time = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)))
  .transform((value) => new Date(Date.parse(value)).toISOString());

interface AttributeRuleSummary {
  count: number;
  keys: string[];
}

// Keep raw key counts separately from sanitized display labels so invisible-only keys still warn.
const attributeKeysSchema = z
  .record(z.string(), z.unknown())
  .transform((value): AttributeRuleSummary | undefined => {
    const rawKeys = Object.keys(value);
    if (rawKeys.length === 0) return undefined;
    return {
      count: rawKeys.length,
      keys: rawKeys.map(inert).filter(Boolean)
    };
  })
  .optional();

const segmentRulesSchema = z.object({
  statuses: z.array(z.string()).optional(),
  tier_ids: z.array(z.string()).optional(),
  minimum_available_balance: z.number().optional(),
  attributes: attributeKeysSchema,
  profile: z.object({
    has_email: z.boolean().optional(),
    has_phone: z.boolean().optional(),
    marketing_consent: z.boolean().optional(),
    attributes: attributeKeysSchema
  }).optional(),
  event: z.object({
    type: z.string().transform(inert),
    minimum_count: z.number().int().optional(),
    within_days: z.number().optional(),
    minimum_value_minor_units: z.number().optional()
  }).optional()
});

type ParsedSegmentRules = z.infer<typeof segmentRulesSchema>;

const segmentSchema = z.object({
  segment_id: z.string(),
  name: z.string().transform(flatten),
  mode: z.enum(["static", "dynamic"]).optional(),
  member_ids: z.array(z.string()).default([]),
  rules: z.unknown().optional(),
  created_at: time.optional(),
  updated_at: time.optional()
}).transform(({ rules: rawRules, mode, ...rest }) => {
  const inferredMode = mode ?? (rawRules !== undefined ? "dynamic" : "static");
  if (rawRules === undefined) {
    return { ...rest, mode: inferredMode, rules: undefined as ParsedSegmentRules | undefined, rulesUnreadable: false };
  }
  const parsedRules = segmentRulesSchema.safeParse(rawRules);
  if (!parsedRules.success) {
    return { ...rest, mode: inferredMode, rules: undefined as ParsedSegmentRules | undefined, rulesUnreadable: true };
  }
  return { ...rest, mode: inferredMode, rules: parsedRules.data, rulesUnreadable: false };
});

// Strict allow-list for GET /admin/api/v1/snapshot: staff accounts, API keys, webhooks,
// customer events/imports, arbitrary profile/member attribute values, run actors, outcomes,
// issued-reward IDs, and raw campaign-run error strings are dropped before any tool runs.
const campaignSnapshotSchema = z.object({
  generated_at: time,
  program: z.object({
    name: z.string().transform(flatten),
    tiers: z.array(z.object({
      tier_id: z.string(),
      name: z.string().transform(flatten)
    })).optional(),
    rewards: z.array(z.object({
      reward_id: z.string(),
      name: z.string().transform(flatten)
    }))
  }),
  members: z.array(z.object({
    member: z.object({
      member_id: z.string(),
      status: z.string(),
      tier_id: z.string().optional(),
      identities: z.array(z.object({ issuer: z.string().optional() })).optional(),
      attributes: z.object({
        name: z.unknown().optional(),
        email: z.unknown().optional(),
        phone: z.unknown().optional(),
        marketing_consent: z.unknown().optional()
      }).optional().catch(undefined)
    }),
    balance: z.object({ unit: z.string().transform(inert), available: z.number() })
  })),
  customer_data: z.object({
    profiles: z.array(z.object({
      member_id: z.string(),
      display_name: z.string().optional(),
      email: z.string().optional(),
      phone: z.string().optional(),
      birth_date: z.string().optional(),
      consent: z.object({ marketing: z.boolean(), source: z.string() })
    }))
  }),
  campaigns: z.object({
    segments: z.array(segmentSchema),
    campaigns: z.array(z.object({
      campaign_id: z.string(),
      name: z.string().transform(flatten),
      reward_id: z.string(),
      segment_id: z.string(),
      status: z.string(),
      holdout_percent: z.number().optional(),
      attribution_window_days: z.number().optional(),
      issued_reward_ttl_seconds: z.number().optional(),
      starts_at: time.optional(),
      ends_at: time.optional(),
      created_at: time.optional(),
      updated_at: time.optional(),
      last_run_at: time.optional()
    })),
    runs: z.array(z.object({
      campaign_id: z.string(),
      started_at: time.optional(),
      completed_at: time.optional(),
      issued: z.number().int().nonnegative().optional(),
      skipped: z.number().int().nonnegative().optional(),
      failed: z.number().int().nonnegative().optional(),
      holdout: z.number().int().nonnegative().optional()
    }))
  })
});

type ParsedCampaignSnapshot = z.infer<typeof campaignSnapshotSchema>;

export type CampaignSegment = ParsedCampaignSnapshot["campaigns"]["segments"][number];
export type CampaignMember = ParsedCampaignSnapshot["members"][number];

export type CampaignProfile = ParsedCampaignSnapshot["customer_data"]["profiles"][number] & {
  has_email: boolean;
  has_phone: boolean;
};

export interface CampaignSnapshot extends Omit<ParsedCampaignSnapshot, "customer_data"> {
  customer_data: {
    profiles: CampaignProfile[];
  };
  /** Worked out before contact details are dropped so opt-out propagation always holds. */
  refused_contacts: RefusedContacts;
}

export interface CampaignToolOptions {
  shareContactDetails: boolean;
  refs: GuestRefs;
}

export interface PreviewSegmentInput {
  segment_id?: string | undefined;
  statuses?: Array<(typeof SEGMENT_MEMBER_STATUSES)[number]> | undefined;
  minimum_available_balance?: number | undefined;
  marketing_consent?: boolean | undefined;
  tier_ids?: string[] | undefined;
  limit?: number | undefined;
}

const isErased = (entry: CampaignMember): boolean =>
  entry.member.identities?.some(({ issuer }) => issuer === "lip-erasure") ?? false;

function computeRefused(data: ParsedCampaignSnapshot): RefusedContacts {
  return refusedContacts({
    generated_at: data.generated_at,
    program: { name: data.program.name, earning: { rate: { unit: "" } }, rewards: [] },
    members: data.members.map(({ member, balance }) => ({
      member: { ...member, joined_at: data.generated_at },
      balance
    })),
    ledger: [],
    issued_rewards: [],
    customer_data: data.customer_data
  });
}

/**
 * Checks the Admin snapshot and retains only what the campaign and segment tools need.
 * Boolean presence flags (has_email, has_phone) and refused_contacts are computed before
 * raw email, phone, and birth_date fields are dropped when keepContactDetails is false.
 */
export function parseCampaignSnapshot(raw: unknown, keepContactDetails: boolean): CampaignSnapshot {
  const parsed = campaignSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("This OpenRegulars server did not answer in a way the campaign tools understand. Update OpenRegulars and the assistant connection to the same version.");
  }
  const data = parsed.data;
  const refused = computeRefused(data);
  const profiles: CampaignProfile[] = data.customer_data.profiles.map((profile) => {
    const flags = {
      has_email: Boolean(profile.email),
      has_phone: Boolean(profile.phone)
    };
    if (keepContactDetails) return { ...profile, ...flags };
    return {
      member_id: profile.member_id,
      display_name: profile.display_name,
      consent: profile.consent,
      ...flags
    };
  });
  const members = keepContactDetails
    ? data.members
    : data.members.map(({ member, balance }) => ({
        member: {
          ...member,
          ...(member.attributes
            ? { attributes: { ...member.attributes, email: undefined, phone: undefined } }
            : {})
        },
        balance
      }));
  return {
    ...data,
    members,
    customer_data: { profiles },
    refused_contacts: refused
  };
}

const count = (amount: number, one: string, many: string) =>
  `${new Intl.NumberFormat("en-US").format(amount)} ${amount === 1 ? one : many}`;

const dateOf = (value: string | Date) =>
  new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(value));

const segmentModeOf = (segment: CampaignSegment): "static" | "dynamic" =>
  segment.mode ?? (segment.rules ? "dynamic" : "static");

function cappedList(items: string[], max = MAX_RULE_KEYS_SHOWN): string {
  const shown = items.slice(0, max);
  const omitted = items.length - shown.length;
  return omitted > 0 ? `${shown.join(", ")}, and ${omitted} more` : shown.join(", ");
}

function marketingOf(
  entry: CampaignMember,
  profile: CampaignProfile | undefined,
  refused: { all: Set<string>; phone: Set<string> }
): "yes" | "no" | "by email only" | "not asked" {
  if (entry.member.status === "closed") return "no";
  const answers = [
    profile?.consent.source === "not_asked" ? undefined : profile?.consent.marketing,
    entry.member.attributes?.marketing_consent
  ].filter((answer): answer is boolean => typeof answer === "boolean");
  const consent = answers.length > 0 ? answers.every(Boolean) : undefined;
  if (consent === false) return "no";
  if (refused.all.has(entry.member.member_id)) return "no";
  if (consent === undefined) return "not asked";
  return refused.phone.has(entry.member.member_id) ? "by email only" : "yes";
}

function guestNameOf(entry: CampaignMember, profile: CampaignProfile | undefined): string {
  if (isErased(entry)) return "No name on record";
  const recorded = typeof entry.member.attributes?.name === "string" && entry.member.attributes.name.trim()
    ? entry.member.attributes.name
    : undefined;
  const first = firstNameOf(profile?.display_name ?? recorded);
  return first ? guestText(first) : "No name on record";
}

function tierLabel(tierId: string, tierNames: Map<string, string>, safeText: (value: string) => string): string {
  const name = tierNames.get(tierId);
  return name ? `${safeText(name)} (${inert(tierId)})` : inert(tierId);
}

interface UnevaluatedRule {
  field: string;
  detail: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Compile one token-bounded regex per call; redact full flattened free text before truncating.
function makeTextRedactor(snapshot: CampaignSnapshot): (value: string) => string {
  const ids = [...new Set([
    ...snapshot.members.map(({ member }) => member.member_id),
    ...snapshot.customer_data.profiles.map(({ member_id }) => member_id)
  ].flatMap((id) => [id, flatten(id)]).filter(Boolean))].sort((left, right) => right.length - left.length);
  if (ids.length === 0) return (value) => truncateText(flatten(value));
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_-])(?:${ids.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}_-])`, "giu");
  return (value) => truncateText(flatten(value).replace(pattern, "[redacted]"));
}

const formatAttributeRule = (attr: AttributeRuleSummary): string => {
  if (attr.keys.length === 0) {
    return `${count(attr.count, "key", "keys")} checked (unprintable key names omitted); values omitted and not evaluated from snapshot`;
  }
  const hidden = attr.count - attr.keys.length;
  const hiddenText = hidden > 0 ? `, plus ${count(hidden, "unprintable key", "unprintable keys")}` : "";
  return `${count(attr.count, "key", "keys")} checked (${cappedList(attr.keys)}${hiddenText}); values omitted and not evaluated from snapshot`;
};

function unevaluatedRulesOf(segment: CampaignSegment): UnevaluatedRule[] {
  if (segment.rulesUnreadable) {
    return [{ field: "rules", detail: "rules unreadable, not evaluated from snapshot" }];
  }
  const rules = segment.rules ?? {};
  const skipped: UnevaluatedRule[] = [];
  if (rules.attributes && rules.attributes.count > 0) {
    skipped.push({ field: "member.attributes", detail: formatAttributeRule(rules.attributes) });
  }
  if (rules.profile?.attributes && rules.profile.attributes.count > 0) {
    skipped.push({ field: "profile.attributes", detail: formatAttributeRule(rules.profile.attributes) });
  }
  if (rules.event) {
    const parts = [
      `type=${rules.event.type}`,
      `min_count=${rules.event.minimum_count ?? 1}`,
      ...(rules.event.within_days !== undefined ? [`within_days=${rules.event.within_days}`] : []),
      ...(rules.event.minimum_value_minor_units !== undefined ? [`min_value_minor_units=${rules.event.minimum_value_minor_units}`] : [])
    ];
    skipped.push({
      field: "event",
      detail: `${parts.join(", ")}; customer events are not included in this snapshot preview`
    });
  }
  return skipped;
}

function describeSegmentRules(
  segment: CampaignSegment,
  tierNames: Map<string, string>,
  safeText: (value: string) => string
): string[] {
  if (segmentModeOf(segment) === "static") return [];
  if (segment.rulesUnreadable) return ["rules unreadable, not evaluated"];
  const rules: ParsedSegmentRules = segment.rules ?? {};
  const lines: string[] = [];
  if (rules.statuses) {
    const statuses = [...new Set(rules.statuses.map(inert))];
    lines.push(`statuses: ${cappedList(statuses) || "none"}`);
  }
  if (rules.tier_ids) {
    const tiers = [...new Set(rules.tier_ids.map((id) => tierLabel(id, tierNames, safeText)))];
    lines.push(`tier_ids: ${cappedList(tiers) || "none"}`);
  }
  if (rules.minimum_available_balance !== undefined) {
    lines.push(`minimum_available_balance: ${rules.minimum_available_balance}`);
  }
  if (rules.profile?.has_email !== undefined) lines.push(`profile.has_email: ${rules.profile.has_email}`);
  if (rules.profile?.has_phone !== undefined) lines.push(`profile.has_phone: ${rules.profile.has_phone}`);
  if (rules.profile?.marketing_consent !== undefined) {
    lines.push(`profile.marketing_consent: ${rules.profile.marketing_consent} (engine checks profile flag only; opt-out propagation is shown in preview)`);
  }
  for (const skipped of unevaluatedRulesOf(segment)) {
    lines.push(`${skipped.field}: ${skipped.detail}`);
  }
  if (lines.length === 0) lines.push("rules: none (matches all members in engine)");
  return lines;
}

interface SegmentEvaluation {
  matched: CampaignMember[];
  erasedExcluded: number;
  missingCount: number;
  unevaluated: UnevaluatedRule[];
  engineConsentDivergence: number;
  emailOnlyExcluded: number;
}

function evaluateSavedSegment(
  segment: CampaignSegment,
  membersById: Map<string, CampaignMember>,
  allMembers: CampaignMember[],
  profilesById: Map<string, CampaignProfile>,
  refused: { all: Set<string>; phone: Set<string> }
): SegmentEvaluation {
  if (segmentModeOf(segment) === "static") {
    const uniqueIds = [...new Set(segment.member_ids)];
    const matched: CampaignMember[] = [];
    let erasedExcluded = 0;
    let missingCount = 0;
    for (const id of uniqueIds) {
      const entry = membersById.get(id);
      if (!entry) {
        missingCount += 1;
        continue;
      }
      if (isErased(entry)) {
        erasedExcluded += 1;
        continue;
      }
      matched.push(entry);
    }
    return { matched, erasedExcluded, missingCount, unevaluated: [], engineConsentDivergence: 0, emailOnlyExcluded: 0 };
  }

  const rules: ParsedSegmentRules = segment.rules ?? {};
  const unevaluated = unevaluatedRulesOf(segment);
  const matched: CampaignMember[] = [];
  let erasedExcluded = 0;
  let engineConsentDivergence = 0;

  for (const entry of allMembers) {
    if (!segment.rulesUnreadable) {
      const { member, balance } = entry;
      if (rules.statuses && !rules.statuses.includes(member.status)) continue;
      if (rules.tier_ids && (!member.tier_id || !rules.tier_ids.includes(member.tier_id))) continue;
      if (rules.minimum_available_balance !== undefined && balance.available < rules.minimum_available_balance) continue;

      // Match campaigns.ts: when profile rules are checked without a profile record, boolean flags evaluate as false.
      const profile = isErased(entry) ? undefined : profilesById.get(member.member_id);
      if (rules.profile?.has_email !== undefined && Boolean(profile?.has_email) !== rules.profile.has_email) continue;
      if (rules.profile?.has_phone !== undefined && Boolean(profile?.has_phone) !== rules.profile.has_phone) continue;
      if (rules.profile?.marketing_consent !== undefined && Boolean(profile?.consent.marketing) !== rules.profile.marketing_consent) continue;

      if (isErased(entry)) {
        erasedExcluded += 1;
        continue;
      }
      if (rules.profile?.marketing_consent === true && marketingOf(entry, profile, refused) !== "yes") {
        engineConsentDivergence += 1;
      }
      matched.push(entry);
      continue;
    }

    if (isErased(entry)) {
      erasedExcluded += 1;
      continue;
    }
    matched.push(entry);
  }

  return { matched, erasedExcluded, missingCount: 0, unevaluated, engineConsentDivergence, emailOnlyExcluded: 0 };
}

function evaluateInlineFilter(
  filter: Omit<PreviewSegmentInput, "segment_id" | "limit">,
  allMembers: CampaignMember[],
  profilesById: Map<string, CampaignProfile>,
  refused: { all: Set<string>; phone: Set<string> }
): SegmentEvaluation {
  const matched: CampaignMember[] = [];
  let erasedExcluded = 0;
  let emailOnlyExcluded = 0;

  for (const entry of allMembers) {
    if (isErased(entry)) {
      erasedExcluded += 1;
      continue;
    }
    const { member, balance } = entry;
    if (filter.statuses && !filter.statuses.includes(member.status as (typeof SEGMENT_MEMBER_STATUSES)[number])) continue;
    if (filter.tier_ids && (!member.tier_id || !filter.tier_ids.includes(member.tier_id))) continue;
    if (filter.minimum_available_balance !== undefined && balance.available < filter.minimum_available_balance) continue;

    if (filter.marketing_consent !== undefined) {
      const profile = profilesById.get(member.member_id);
      const answer = marketingOf(entry, profile, refused);
      if (filter.marketing_consent) {
        if (answer === "by email only") {
          emailOnlyExcluded += 1;
          continue;
        }
        if (answer !== "yes") continue;
      } else if (answer !== "no") {
        continue;
      }
    }
    matched.push(entry);
  }

  return { matched, erasedExcluded, missingCount: 0, unevaluated: [], engineConsentDivergence: 0, emailOnlyExcluded };
}

interface RunAggregate {
  runs: number;
  issued: bigint;
  issuedMissing: boolean;
  skipped: bigint;
  skippedMissing: boolean;
  failed: bigint;
  failedMissing: boolean;
  holdout: bigint;
  holdoutMissing: boolean;
}

const fmtBigInt = (value: bigint) => new Intl.NumberFormat("en-US").format(value);
const fmtCount = (value: bigint, missing: boolean) => (missing ? "unknown" : fmtBigInt(value));

export function listCampaigns(
  snapshot: CampaignSnapshot,
  statusFilter?: (typeof CAMPAIGN_STATUSES)[number]
): string {
  const safeText = makeTextRedactor(snapshot);
  const rewardNames = new Map(snapshot.program.rewards.map(({ reward_id, name }) => [reward_id, name]));
  const segmentNames = new Map(snapshot.campaigns.segments.map(({ segment_id, name }) => [segment_id, name]));
  const runStats = new Map<string, RunAggregate>();
  for (const run of snapshot.campaigns.runs) {
    const current = runStats.get(run.campaign_id) ?? {
      runs: 0,
      issued: 0n,
      issuedMissing: false,
      skipped: 0n,
      skippedMissing: false,
      failed: 0n,
      failedMissing: false,
      holdout: 0n,
      holdoutMissing: false
    };
    current.runs += 1;
    if (run.issued === undefined) current.issuedMissing = true;
    else current.issued += BigInt(run.issued);
    if (run.skipped === undefined) current.skippedMissing = true;
    else current.skipped += BigInt(run.skipped);
    if (run.failed === undefined) current.failedMissing = true;
    else current.failed += BigInt(run.failed);
    if (run.holdout === undefined) current.holdoutMissing = true;
    else current.holdout += BigInt(run.holdout);
    runStats.set(run.campaign_id, current);
  }

  const filtered = statusFilter
    ? snapshot.campaigns.campaigns.filter((campaign) => campaign.status === statusFilter)
    : snapshot.campaigns.campaigns;

  const heading = `Campaigns for ${safeText(snapshot.program.name)} (as of ${dateOf(snapshot.generated_at)}, read-only)${statusFilter ? ` — status: ${statusFilter}` : ""}.`;
  const footer = "Read-only: no campaigns were created, changed, paused, or run. Member IDs from guest records, issued reward IDs, run actors, and raw run error strings are omitted; free-text names and IDs set in Admin are shown as sanitized data.";

  if (filtered.length === 0) {
    return [
      heading,
      statusFilter ? `No campaigns with status "${statusFilter}".` : "No campaigns configured yet.",
      footer
    ].join("\n");
  }

  const shown = filtered.slice(0, MAX_CAMPAIGNS_SHOWN);
  const omitted = filtered.length - shown.length;
  let anyFailures = false;

  const lines = shown.map((campaign, index) => {
    const rewardName = rewardNames.get(campaign.reward_id);
    const segmentName = segmentNames.get(campaign.segment_id);
    const stats = runStats.get(campaign.campaign_id);
    if (stats && stats.failed > 0n) anyFailures = true;

    const runSummary = stats
      ? (() => {
          const skippedText = !stats.skippedMissing && !stats.holdoutMissing
            ? `skipped: ${fmtBigInt(stats.skipped)}, including ${fmtBigInt(stats.holdout)} holdout`
            : `skipped: ${fmtCount(stats.skipped, stats.skippedMissing)}, holdout: ${fmtCount(stats.holdout, stats.holdoutMissing)}`;
          return `retained runs (server keeps the latest 100): ${stats.runs} (issued: ${fmtCount(stats.issued, stats.issuedMissing)}, ${skippedText}, failed: ${fmtCount(stats.failed, stats.failedMissing)})`;
        })()
      : "retained runs (server keeps the latest 100): 0";

    const details: string[] = [
      `status: ${inert(campaign.status)}`,
      `reward: ${rewardName ? `${safeText(rewardName)} (${inert(campaign.reward_id)})` : inert(campaign.reward_id)}`,
      `segment: ${segmentName ? `${safeText(segmentName)} (${inert(campaign.segment_id)})` : inert(campaign.segment_id)}`,
      ...(campaign.starts_at ? [`starts_at: ${campaign.starts_at}`] : []),
      ...(campaign.ends_at ? [`ends_at: ${campaign.ends_at}`] : []),
      ...(campaign.holdout_percent !== undefined ? [`holdout_percent: ${campaign.holdout_percent}%`] : []),
      ...(campaign.attribution_window_days !== undefined ? [`attribution_window_days: ${campaign.attribution_window_days}`] : []),
      ...(campaign.issued_reward_ttl_seconds !== undefined ? [`issued_reward_ttl_seconds: ${campaign.issued_reward_ttl_seconds}`] : []),
      ...(campaign.last_run_at ? [`last_run_at: ${campaign.last_run_at}`] : []),
      runSummary
    ];
    return `${index + 1}. ${safeText(campaign.name)} (campaign_id: ${inert(campaign.campaign_id)}) — ${details.join(" | ")}`;
  });

  return [
    heading,
    `Total matching campaigns: ${filtered.length}.${omitted > 0 ? ` Showing the first ${shown.length}.` : ""}`,
    ...lines,
    ...(omitted > 0 ? [`...and ${count(omitted, "more campaign", "more campaigns")} omitted.`] : []),
    ...(anyFailures ? ["Note: One or more runs recorded failures. Raw error strings are omitted here because they may hold guest details; inspect them in Admin."] : []),
    footer
  ].join("\n");
}

export function listSegments(snapshot: CampaignSnapshot): string {
  const safeText = makeTextRedactor(snapshot);
  const segments = snapshot.campaigns.segments;
  const heading = `Segments for ${safeText(snapshot.program.name)} (as of ${dateOf(snapshot.generated_at)}, read-only).`;
  const footer = "Read-only: no segments were created, modified, or deleted. Member IDs from guest records, contact details, and raw attribute values are omitted; free-text names and IDs set in Admin are shown as sanitized data.";

  if (segments.length === 0) {
    return [heading, "No segments configured yet.", footer].join("\n");
  }

  const tierNames = new Map((snapshot.program.tiers ?? []).map(({ tier_id, name }) => [tier_id, name]));
  const membersById = new Map(snapshot.members.map((entry) => [entry.member.member_id, entry]));
  const profilesById = new Map(snapshot.customer_data.profiles.map((profile) => [profile.member_id, profile]));
  const refused = {
    all: new Set(snapshot.refused_contacts.all),
    phone: new Set(snapshot.refused_contacts.phone)
  };

  const shown = segments.slice(0, MAX_SEGMENTS_SHOWN);
  const omitted = segments.length - shown.length;

  const lines = shown.map((segment, index) => {
    const mode = segmentModeOf(segment);
    const evaluation = evaluateSavedSegment(segment, membersById, snapshot.members, profilesById, refused);
    const countParts: string[] = [];
    if (evaluation.unevaluated.length > 0) {
      countParts.push(`candidates: at most ${count(evaluation.matched.length, "member", "members")} (partial — unevaluated rules may narrow this)`);
    } else {
      countParts.push(`members: ${evaluation.matched.length}`);
    }
    if (evaluation.erasedExcluded > 0) {
      countParts.push(`erased excluded: ${evaluation.erasedExcluded}`);
    }
    if (evaluation.missingCount > 0) {
      countParts.push(`not in snapshot: ${evaluation.missingCount}`);
    }
    const cleanedId = inert(segment.segment_id);
    if (segment.segment_id !== cleanedId) {
      countParts.push("lookup ID differs from raw Admin ID after text cleanup");
    }
    const ruleSummary = describeSegmentRules(segment, tierNames, safeText);
    const header = `${index + 1}. ${safeText(segment.name)} (segment_id: ${cleanedId}) — mode: ${mode} | ${countParts.join(" | ")}`;
    return ruleSummary.length > 0
      ? `${header}\n   rules: ${ruleSummary.join("; ")}`
      : header;
  });

  return [
    heading,
    `Total segments: ${segments.length}.${omitted > 0 ? ` Showing the first ${shown.length}.` : ""}`,
    ...lines,
    ...(omitted > 0 ? [`...and ${count(omitted, "more segment", "more segments")} omitted.`] : []),
    footer
  ].join("\n");
}

export function previewSegment(
  snapshot: CampaignSnapshot,
  input: PreviewSegmentInput,
  options: CampaignToolOptions
): string {
  const hasSegmentId = input.segment_id !== undefined && plainText(input.segment_id) !== "";
  const hasInline = input.statuses !== undefined
    || input.minimum_available_balance !== undefined
    || input.marketing_consent !== undefined
    || input.tier_ids !== undefined;

  if (!hasSegmentId && !hasInline) {
    return "Provide either segment_id (from lip_list_segments) or at least one inline filter (statuses, minimum_available_balance, marketing_consent, tier_ids).";
  }
  if (hasSegmentId && hasInline) {
    return "Provide either segment_id OR inline filters, not both.";
  }

  const safeText = makeTextRedactor(snapshot);
  const tierNames = new Map((snapshot.program.tiers ?? []).map(({ tier_id, name }) => [tier_id, name]));
  const membersById = new Map(snapshot.members.map((entry) => [entry.member.member_id, entry]));
  const profilesById = new Map(snapshot.customer_data.profiles.map((profile) => [profile.member_id, profile]));
  const refused = {
    all: new Set(snapshot.refused_contacts.all),
    phone: new Set(snapshot.refused_contacts.phone)
  };
  const limit = Math.min(Math.max(input.limit ?? MAX_PREVIEW_SAMPLE, 1), MAX_PREVIEW_SAMPLE);

  let title: string;
  let filterLines: string[] = [];
  let evaluation: SegmentEvaluation;

  if (hasSegmentId) {
    const wanted = plainText(input.segment_id!);
    const cleanedWanted = inert(wanted);
    // Check sanitized-ID collisions before exact match and never echo caller input in error replies.
    const cleanedMatches = snapshot.campaigns.segments.filter(
      (candidate) => inert(candidate.segment_id) === cleanedWanted
    );
    if (cleanedMatches.length > 1) {
      return "More than one segment matches that ID after text cleanup. Choose a distinct segment ID in Admin.";
    }
    const segment = cleanedMatches.find((candidate) => candidate.segment_id === wanted) ?? cleanedMatches[0];
    if (!segment) {
      return "That segment was not found. Call lip_list_segments to see available segments.";
    }
    const mode = segmentModeOf(segment);
    const cleanedId = inert(segment.segment_id);
    const idNote = segment.segment_id !== cleanedId ? "; lookup ID differs from raw Admin ID after text cleanup" : "";
    title = `Segment preview: ${safeText(segment.name)} (segment_id: ${cleanedId}, mode: ${mode}${idNote})`;
    filterLines = describeSegmentRules(segment, tierNames, safeText);
    evaluation = evaluateSavedSegment(segment, membersById, snapshot.members, profilesById, refused);
  } else {
    title = "Segment preview: inline candidate filter";
    const parts: string[] = [];
    if (input.statuses) parts.push(`statuses: ${cappedList([...new Set(input.statuses)]) || "none"}`);
    if (input.tier_ids) parts.push(`tier_ids: ${cappedList([...new Set(input.tier_ids.map((id) => tierLabel(id, tierNames, safeText)))]) || "none"}`);
    if (input.minimum_available_balance !== undefined) parts.push(`minimum_available_balance: ${input.minimum_available_balance}`);
    if (input.marketing_consent !== undefined) {
      parts.push(`marketing_consent: ${input.marketing_consent} (${input.marketing_consent ? "effective answer 'yes' only, honoring opt-outs" : "effective answer 'no', honoring opt-outs"})`);
    }
    filterLines = parts;
    evaluation = evaluateInlineFilter(input, snapshot.members, profilesById, refused);
  }

  // Deterministic ordering by ephemeral session reference so raw member IDs never influence output order.
  const ordered = evaluation.matched
    .map((entry) => ({ entry, ref: options.refs.refFor(entry.member.member_id) }))
    .sort((left, right) => left.ref.localeCompare(right.ref));
  const shown = ordered.slice(0, limit);
  const omitted = ordered.length - shown.length;

  const lines: string[] = [
    `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(snapshot.generated_at)}, read-only preview.\n`,
    title,
    ...(filterLines.length > 0 ? [`Rules: ${filterLines.join("; ")}`] : []),
    evaluation.unevaluated.length > 0
      ? `Candidate upper bound: ${count(ordered.length, "guest", "guests")} (unevaluated rules may narrow this further).`
      : `Matched guests: ${count(ordered.length, "guest", "guests")}.`
  ];

  if (evaluation.erasedExcluded > 0) {
    lines.push(`Excluded erased members: ${evaluation.erasedExcluded} (never shown in previews).`);
  }
  if (evaluation.missingCount > 0) {
    lines.push(`Members not found in current snapshot: ${evaluation.missingCount}.`);
  }
  if (evaluation.unevaluated.length > 0) {
    lines.push(
      "Warning — rules not evaluated from snapshot:",
      ...evaluation.unevaluated.map((rule) => `- ${rule.field}: ${rule.detail}`)
    );
  }
  if (evaluation.engineConsentDivergence > 0) {
    lines.push(
      `Warning: ${count(evaluation.engineConsentDivergence, "matched guest does", "matched guests do")} not have effective marketing permission "yes" (opt-out wins across member attributes, closed accounts, or shared email/phone). The campaign engine checks profile.consent.marketing only.`
    );
  }
  if (evaluation.emailOnlyExcluded > 0) {
    lines.push(
      `Note: ${count(evaluation.emailOnlyExcluded, "additional guest matches", "additional guests match")} the other filters with marketing answer "by email only" (excluded by marketing_consent: true; review separately if sending email only).`
    );
  }

  if (shown.length === 0) {
    lines.push("No guests match.");
  } else {
    lines.push(
      `Showing ${shown.length} of ${ordered.length} (max ${MAX_PREVIEW_SAMPLE}):`,
      ...shown.map(({ entry, ref }, index) => {
        const profile = profilesById.get(entry.member.member_id);
        const answer = marketingOf(entry, profile, refused);
        const parts = [
          `${guestNameOf(entry, profile)} (reference ${ref})`,
          `status: ${inert(entry.member.status)}`,
          `balance: ${amountOf(entry.balance.available, entry.balance.unit)}`,
          ...(entry.member.tier_id ? [`tier: ${tierLabel(entry.member.tier_id, tierNames, safeText)}`] : []),
          `marketing: ${answer}`
        ];
        return `${index + 1}. ${parts.join(" | ")}`;
      })
    );
    if (omitted > 0) {
      lines.push(`...and ${count(omitted, "more matched guest", "more matched guests")} omitted (preview capped at ${MAX_PREVIEW_SAMPLE}).`);
    }
  }

  lines.push(
    "",
    "Marketing messages may go only to guests marked yes, and only by email to those marked by email only. Read-only: no segment was saved, no message was sent, and no reward was issued. Member IDs from guest records, contact details, and raw attribute values are omitted; free-text names and IDs set in Admin are shown as sanitized data."
  );
  return lines.join("\n");
}

/** Read-only campaign and segment inspection tools. */
export function registerCampaignTools(
  server: McpServer,
  options: CampaignToolOptions,
  loadSnapshot: () => Promise<CampaignSnapshot>
): void {
  server.registerTool(
    "lip_list_campaigns",
    {
      description: `List configured reward campaigns with status, reward, segment, schedule, holdout, attribution window, and aggregate run counts (issued, skipped, failed, holdout). Read-only; omits member IDs, issued reward IDs, run actors, and raw error strings. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({
        status: z.enum(CAMPAIGN_STATUSES).optional()
          .describe("Optional campaign status filter (draft, active, paused, scheduled, completed, expired)")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ status }) => text(listCampaigns(await loadSnapshot(), status))
  );

  server.registerTool(
    "lip_list_segments",
    {
      description: `List static and dynamic segments with member counts and safe rule summaries. Read-only; omits member IDs, contact details, and raw attribute values. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true }
    },
    async () => text(listSegments(await loadSnapshot()))
  );

  server.registerTool(
    "lip_preview_segment",
    {
      description: `Preview matching guests for either a saved segment_id or an inline candidate rule filter (statuses, minimum_available_balance, marketing_consent, tier_ids). Returns total count and up to ${MAX_PREVIEW_SAMPLE} sample guests with ephemeral references, first name, status, balance, and marketing answer (honoring opt-outs). Explicitly flags any segment rules that cannot be evaluated from the snapshot. Read-only; saves nothing and sends nothing. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({
        segment_id: z.string().min(1).max(200).optional()
          .describe("Saved segment ID from lip_list_segments. Provide either segment_id OR inline rule filters."),
        statuses: z.array(z.enum(SEGMENT_MEMBER_STATUSES)).max(SEGMENT_MEMBER_STATUSES.length).optional()
          .describe("Inline filter: member account statuses"),
        minimum_available_balance: z.number().optional()
          .describe("Inline filter: minimum available balance"),
        marketing_consent: z.boolean().optional()
          .describe("Inline filter: true matches effective marketing answer 'yes' (honoring opt-outs); false matches 'no'"),
        tier_ids: z.array(z.string().min(1).max(128)).max(50).optional()
          .describe("Inline filter: member tier IDs"),
        limit: z.number().int().min(1).max(MAX_PREVIEW_SAMPLE).optional()
          .describe(`Maximum sample guests to display (defaults to ${MAX_PREVIEW_SAMPLE}, max ${MAX_PREVIEW_SAMPLE})`)
      }),
      annotations: { readOnlyHint: true }
    },
    async (input) => text(previewSegment(await loadSnapshot(), input, options))
  );
}

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });
