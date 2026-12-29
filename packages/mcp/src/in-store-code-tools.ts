import {
  IdSchema,
  IssuedRewardArtifactSchema,
  OrderChannelSchema,
  validate
} from "@loyalty-interchange/protocol";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isErasedMember, summarizeGuests, type GuestSnapshot } from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, inert, isGuestRef, type GuestRefs } from "./guest-text.js";
import { labelOf, resolveGuest } from "./guest-tools.js";
import { plainText } from "./plain-text.js";

const DEFAULT_TTL_SECONDS = 300;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 900;
const MAX_ITEMS_SHOWN = 50;
const LONGEST_ID = 80;
const PREVIEW_MEMBER_PLACEHOLDER = "guest-placeholder-001";
const REDACTED_TOKEN_PLACEHOLDER = "<SINGLE_USE_TOKEN_GENERATED_SERVER_SIDE>";
const WHERE_RESULTS_GO = "Results go to the AI app you use and to whoever runs it.";
const OMITTED_FOOTER =
  "Read-only: no rewards were reserved, released, redeemed, or cancelled. Member IDs, issued reward IDs, and coupon/QR values are omitted here.";

const IN_STORE_CHANNELS = ["counter", "in_store", "kiosk"] as const;
export type InStoreChannel = (typeof IN_STORE_CHANNELS)[number];

export interface InStoreCodeToolOptions {
  shareContactDetails: boolean;
  refs: GuestRefs;
}

type ReservationRecord = NonNullable<GuestSnapshot["reservations"]>[number];
type IssuedRewardRecord = GuestSnapshot["issued_rewards"][number];
type Bucket = "past_due_reservation" | "reserved_online" | "available_in_store" | "inactive";

interface ClassifiedItem {
  bucket: Bucket;
  priority: 0 | 1 | 2 | 3;
  sortTime: number;
  sortKey: string;
  line: string;
}

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });
const count = (amount: number, one: string, many: string) =>
  `${new Intl.NumberFormat("en-US").format(amount)} ${amount === 1 ? one : many}`;

function dateOf(value: string | Date): string {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(parsed)) return "unknown date";
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(parsed));
}

function inertId(value: string): string {
  return plainText(value).replace(/\p{Pd}/gu, "-").replace(/</g, "‹").replace(/>/g, "›");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactMemberIds(value: string, sortedMemberIds: string[]): string {
  let result = value;
  for (const id of sortedMemberIds) {
    if (!id) continue;
    const escaped = escapeRegExp(id);
    const pattern = id.length >= 4
      ? new RegExp(escaped, "gi")
      : new RegExp(`(^|[^A-Za-z0-9])${escaped}(?=$|[^A-Za-z0-9])`, "gi");
    result = result.replace(pattern, (_match, prefix?: string) =>
      id.length >= 4 ? "[redacted]" : `${prefix ?? ""}[redacted]`
    );
  }
  return result;
}

function truncateId(value: string): string {
  const chars = [...value];
  return chars.length > LONGEST_ID ? `${chars.slice(0, LONGEST_ID).join("")}…` : value;
}

function safeOperationalId(value: string, sortedMemberIds: string[]): string {
  return truncateId(redactMemberIds(inertId(value), sortedMemberIds));
}

function isPastDue(expiresAt: string | undefined, nowMs: number): boolean {
  return expiresAt !== undefined && Date.parse(expiresAt) <= nowMs;
}

function formatReservationMeta(
  reservation: ReservationRecord,
  nowMs: number,
  sortedMemberIds: string[]
): string[] {
  const parts: string[] = [];
  if (reservation.order_id) parts.push(`order: ${safeOperationalId(reservation.order_id, sortedMemberIds)}`);
  if (reservation.location_id) parts.push(`location: ${safeOperationalId(reservation.location_id, sortedMemberIds)}`);
  if (reservation.created_at) parts.push(`held since ${dateOf(reservation.created_at)}`);
  if (reservation.expires_at) {
    parts.push(
      isPastDue(reservation.expires_at, nowMs)
        ? `hold expired ${dateOf(reservation.expires_at)} (past-due — release/reconcile in Admin)`
        : `hold expires ${dateOf(reservation.expires_at)}`
    );
  } else {
    parts.push("hold expiry not available in this snapshot");
  }
  return parts;
}

function formatArtifact(reward: IssuedRewardRecord): string {
  return reward.artifact ? `artifact: ${reward.artifact.type} (value hidden)` : "artifact: none";
}

function pickPrimaryHold(holds: ReservationRecord[]): ReservationRecord {
  return [...holds].sort((left, right) => {
    const leftExp = left.expires_at ? Date.parse(left.expires_at) : Number.POSITIVE_INFINITY;
    const rightExp = right.expires_at ? Date.parse(right.expires_at) : Number.POSITIVE_INFINITY;
    return leftExp - rightExp;
  })[0]!;
}

/**
 * Inspects one guest's issued rewards and reservations to separate online checkout
 * holds and past-due stuck reservations from rewards ready for in-store scan.
 */
export function checkRedemptionConflicts(
  snapshot: GuestSnapshot,
  query: string,
  options: InStoreCodeToolOptions
): string {
  const summary = summarizeGuests(snapshot);
  const resolved = resolveGuest(summary, query, options, "lip_check_redemption_conflicts");
  if (resolved.kind === "text") return resolved.body;

  const { guest, caution } = resolved;
  const nowMs = summary.at.getTime();
  const memberEntry = snapshot.members.find(({ member }) => member.member_id === guest.memberId);
  const erased = memberEntry ? isErasedMember(memberEntry) : false;
  const guestLabel = erased
    ? `No name on record (reference ${options.refs.refFor(guest.memberId)})`
    : labelOf(guest, options);

  const knownMemberIds = [...new Set([
    ...snapshot.members.map(({ member }) => member.member_id),
    ...snapshot.issued_rewards.map((reward) => reward.member_id),
    ...(snapshot.reservations ?? []).flatMap((reservation) => reservation.member_id ? [reservation.member_id] : []),
    ...snapshot.customer_data.profiles.map((profile) => profile.member_id)
  ].flatMap((id) => [id, inertId(id)]).filter(Boolean))].sort((left, right) => right.length - left.length);

  const rewardNames = new Map(snapshot.program.rewards.map(({ reward_id, name }) => [reward_id, name]));
  const reservations = snapshot.reservations ?? [];
  const activeReservationsByIssuedId = new Map<string, ReservationRecord[]>();
  const standaloneGuestHolds: ReservationRecord[] = [];
  const historicalReservationCounts = { captured: 0, reversed: 0, expired: 0, other: 0 };

  const guestRewards = snapshot.issued_rewards.filter((reward) => reward.member_id === guest.memberId);
  const guestIssuedRewardMap = new Map(
    guestRewards
      .filter((reward): reward is IssuedRewardRecord & { issued_reward_id: string } => Boolean(reward.issued_reward_id))
      .map((reward) => [reward.issued_reward_id, reward])
  );

  for (const reservation of reservations) {
    const belongsToGuest = reservation.member_id === guest.memberId;
    const matchesGuestIssued = reservation.issued_reward_id !== undefined && guestIssuedRewardMap.has(reservation.issued_reward_id);
    if (!belongsToGuest && !matchesGuestIssued) continue;

    if (reservation.status !== "reserved") {
      if (reservation.status === "captured") historicalReservationCounts.captured += 1;
      else if (reservation.status === "reversed") historicalReservationCounts.reversed += 1;
      else if (reservation.status === "expired") historicalReservationCounts.expired += 1;
      else historicalReservationCounts.other += 1;
      continue;
    }

    if (reservation.issued_reward_id) {
      const list = activeReservationsByIssuedId.get(reservation.issued_reward_id);
      if (list) list.push(reservation);
      else activeReservationsByIssuedId.set(reservation.issued_reward_id, [reservation]);
    } else if (belongsToGuest) {
      standaloneGuestHolds.push(reservation);
    }
  }

  const items: ClassifiedItem[] = [];
  const handledIssuedHoldIds = new Set<string>();

  for (const reward of guestRewards) {
    const title = rewardNames.get(reward.reward_id) ?? "Reward";
    const rewardIdText = inertId(reward.reward_id);
    const holds = reward.issued_reward_id ? activeReservationsByIssuedId.get(reward.issued_reward_id) : undefined;

    if (holds && holds.length > 0 && reward.issued_reward_id) {
      handledIssuedHoldIds.add(reward.issued_reward_id);
      const primaryHold = pickPrimaryHold(holds);
      const holdPastDue = isPastDue(primaryHold.expires_at, nowMs);
      const rewardPastDue = isPastDue(reward.expires_at, nowMs);
      const mismatchNote = reward.status !== "issued"
        ? `reward state mismatch (issued reward is ${inert(reward.status)} while reservation is still reserved)`
        : undefined;
      const details = [
        formatArtifact(reward),
        ...(holds.length > 1 ? [`${count(holds.length, "active reservation", "active reservations")} on this reward`] : []),
        ...(mismatchNote ? [mismatchNote] : []),
        ...(rewardPastDue ? [`reward expiry passed ${dateOf(reward.expires_at!)}, still held by reservation`] : []),
        ...formatReservationMeta(primaryHold, nowMs, knownMemberIds)
      ];
      const bucket: Bucket = holdPastDue ? "past_due_reservation" : "reserved_online";
      const tag = holdPastDue ? "[past-due hold]" : "[reserved online — do NOT scan in-store]";
      items.push({
        bucket,
        priority: holdPastDue ? 0 : 1,
        sortTime: primaryHold.expires_at ? Date.parse(primaryHold.expires_at) : Number.POSITIVE_INFINITY,
        sortKey: rewardIdText,
        line: `- ${tag} ${title} (reward_id: ${rewardIdText}) — ${details.join("; ")}`
      });
      continue;
    }

    if (reward.status === "issued" && !isPastDue(reward.expires_at, nowMs)) {
      const details = [
        formatArtifact(reward),
        ...(reward.issued_at ? [`issued ${dateOf(reward.issued_at)}`] : []),
        ...(reward.expires_at ? [`expires ${dateOf(reward.expires_at)}`] : [])
      ];
      items.push({
        bucket: "available_in_store",
        priority: 2,
        sortTime: -(reward.issued_at ? Date.parse(reward.issued_at) : 0),
        sortKey: rewardIdText,
        line: `- [ready in-store] ${title} (reward_id: ${rewardIdText}) — ${details.join("; ")}`
      });
      continue;
    }

    const effectiveStatus = reward.status === "issued" ? "expired"
      : reward.status === "redeemed" || reward.status === "expired" || reward.status === "cancelled"
        ? reward.status
        : inert(reward.status);
    const details = [
      formatArtifact(reward),
      ...(reward.redeemed_at ? [`redeemed ${dateOf(reward.redeemed_at)}`] : []),
      ...(reward.cancelled_at ? [`cancelled ${dateOf(reward.cancelled_at)}`] : []),
      ...(effectiveStatus === "expired" && reward.expires_at ? [`expired ${dateOf(reward.expires_at)}`] : []),
      ...(reward.has_cancellation_reason ? ["cancellation reason on record"] : [])
    ];
    const activityTime = reward.redeemed_at ?? reward.cancelled_at ?? reward.expires_at ?? reward.issued_at;
    items.push({
      bucket: "inactive",
      priority: 3,
      sortTime: -(activityTime ? Date.parse(activityTime) : 0),
      sortKey: rewardIdText,
      line: `- [${effectiveStatus}] ${title} (reward_id: ${rewardIdText}) — ${details.join("; ")}`
    });
  }

  // Active reservations on issued_reward_ids not present in this guest's issued_rewards list.
  for (const [issuedRewardId, holds] of activeReservationsByIssuedId.entries()) {
    if (handledIssuedHoldIds.has(issuedRewardId)) continue;
    for (const hold of holds) {
      const holdPastDue = isPastDue(hold.expires_at, nowMs);
      const title = hold.reward_id ? (rewardNames.get(hold.reward_id) ?? "Reward") : "Issued reward";
      const rewardIdText = hold.reward_id ? inertId(hold.reward_id) : "unknown";
      const details = [
        "no matching issued reward row on record for this guest",
        ...formatReservationMeta(hold, nowMs, knownMemberIds)
      ];
      items.push({
        bucket: holdPastDue ? "past_due_reservation" : "reserved_online",
        priority: holdPastDue ? 0 : 1,
        sortTime: hold.expires_at ? Date.parse(hold.expires_at) : Number.POSITIVE_INFINITY,
        sortKey: rewardIdText,
        line: `- ${holdPastDue ? "[past-due hold]" : "[reserved online — do NOT scan in-store]"} ${title} (reward_id: ${rewardIdText}) — ${details.join("; ")}`
      });
    }
  }

  // Balance-based reservations (not linked to an issued reward ID).
  for (const hold of standaloneGuestHolds) {
    const holdPastDue = isPastDue(hold.expires_at, nowMs);
    const title = hold.reward_id ? (rewardNames.get(hold.reward_id) ?? "Reward") : "Reward";
    const rewardIdText = hold.reward_id ? inertId(hold.reward_id) : "unknown";
    const details = [
      "balance reservation (no issued coupon)",
      ...formatReservationMeta(hold, nowMs, knownMemberIds)
    ];
    items.push({
      bucket: holdPastDue ? "past_due_reservation" : "reserved_online",
      priority: holdPastDue ? 0 : 1,
      sortTime: hold.expires_at ? Date.parse(hold.expires_at) : Number.POSITIVE_INFINITY,
      sortKey: rewardIdText,
      line: `- ${holdPastDue ? "[past-due hold]" : "[reserved online — do NOT scan in-store]"} ${title} (reward_id: ${rewardIdText}) — ${details.join("; ")}`
    });
  }

  const bucketCounts: Record<Bucket, number> = {
    past_due_reservation: items.filter((item) => item.bucket === "past_due_reservation").length,
    reserved_online: items.filter((item) => item.bucket === "reserved_online").length,
    available_in_store: items.filter((item) => item.bucket === "available_in_store").length,
    inactive: items.filter((item) => item.bucket === "inactive").length
  };

  items.sort((left, right) => {
    if (left.priority !== right.priority) return left.priority - right.priority;
    if (left.sortTime !== right.sortTime) return left.sortTime - right.sortTime;
    return left.sortKey.localeCompare(right.sortKey);
  });

  const shown = items.slice(0, MAX_ITEMS_SHOWN);
  const omittedCount = items.length - shown.length;
  const header = [
    `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, read-only redemption conflict check.\n`,
    ...caution,
    `Guest: ${guestLabel}`,
    `Account: ${inert(guest.status)}.${erased ? " Note: erased account; personal details are omitted." : ""}`
  ];

  const hasHistoricalReservations =
    historicalReservationCounts.captured > 0 ||
    historicalReservationCounts.reversed > 0 ||
    historicalReservationCounts.expired > 0 ||
    historicalReservationCounts.other > 0;

  if (items.length === 0) {
    return [
      ...header,
      "No issued rewards or active reservations on record for this guest.",
      ...(hasHistoricalReservations
        ? [`Historical reservations: ${historicalReservationCounts.captured} captured, ${historicalReservationCounts.reversed} reversed, ${historicalReservationCounts.expired} expired.`]
        : []),
      OMITTED_FOOTER
    ].join("\n");
  }

  const sections: Array<{ bucket: Bucket; heading: string }> = [
    { bucket: "past_due_reservation", heading: "Past-due reservations (stuck holds — reconcile/release in Admin)" },
    { bucket: "reserved_online", heading: "Reserved for online checkout (do NOT scan in-store)" },
    { bucket: "available_in_store", heading: "Available for in-store scan" },
    { bucket: "inactive", heading: "Redeemed, expired, or cancelled" }
  ];

  const body: string[] = [
    ...header,
    `Summary: ${bucketCounts.past_due_reservation} past-due hold(s), ${bucketCounts.reserved_online} reserved online, ${bucketCounts.available_in_store} ready for in-store scan, ${bucketCounts.inactive} redeemed/expired/cancelled.`,
    ...(bucketCounts.past_due_reservation > 0 || bucketCounts.reserved_online > 0
      ? ["Note: OpenRegulars RedemptionReservation records do not store channel, so any active reservation is treated as a possible online-checkout conflict."]
      : [])
  ];

  for (const { bucket, heading } of sections) {
    const rows = shown.filter((item) => item.bucket === bucket);
    if (rows.length === 0) continue;
    body.push("", `## ${heading}`, ...rows.map((row) => row.line));
  }

  if (hasHistoricalReservations) {
    body.push(
      "",
      `Historical reservations (non-active): ${historicalReservationCounts.captured} captured, ${historicalReservationCounts.reversed} reversed, ${historicalReservationCounts.expired} expired${historicalReservationCounts.other > 0 ? `, ${historicalReservationCounts.other} other` : ""}.`
    );
  }

  if (omittedCount > 0) {
    body.push(`...and ${count(omittedCount, "more item", "more items")} omitted (showing ${MAX_ITEMS_SHOWN}, prioritizing past-due holds and active online reservations first).`);
  }

  body.push(OMITTED_FOOTER);
  return body.join("\n");
}

function formatIssues(issues: Array<{ path: string; message: string; keyword: string }>): string {
  return issues.map((issue) => `${issue.path || "/"} ${issue.message} (${issue.keyword})`).join("; ");
}

export interface InStoreTokenPreviewInput {
  reward_id: string;
  ttl_seconds?: number | undefined;
  channel?: InStoreChannel | undefined;
  location_id?: string | undefined;
  guest_ref_or_placeholder?: string | undefined;
}

/**
 * Pure local preview/spec builder for short-lived, single-use in-store redemption codes.
 * Never generates a live token, reserves a reward, or makes a server call.
 */
export function previewInStoreToken(input: InStoreTokenPreviewInput, now = new Date()): string {
  const ttlSeconds = input.ttl_seconds ?? DEFAULT_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < MIN_TTL_SECONDS || ttlSeconds > MAX_TTL_SECONDS) {
    throw new RangeError(`ttl_seconds must be an integer between ${MIN_TTL_SECONDS} and ${MAX_TTL_SECONDS}.`);
  }

  const channel: InStoreChannel = input.channel ?? "counter";
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  const rawMember = input.guest_ref_or_placeholder ? plainText(input.guest_ref_or_placeholder) : undefined;
  const replacedSessionRef = rawMember !== undefined && isGuestRef(rawMember.toLowerCase());
  const memberId = !rawMember || replacedSessionRef ? PREVIEW_MEMBER_PLACEHOLDER : rawMember;
  const locationId = input.location_id ? plainText(input.location_id) : undefined;

  const rewardIdCheck = validate(IdSchema, input.reward_id);
  const memberIdCheck = validate(IdSchema, memberId);
  const locationIdCheck = locationId !== undefined ? validate(IdSchema, locationId) : undefined;
  const channelCheck = validate(OrderChannelSchema, channel);
  const artifactCheck = validate(IssuedRewardArtifactSchema, {
    type: "qr_code",
    value: REDACTED_TOKEN_PLACEHOLDER
  });

  const contract = {
    token: REDACTED_TOKEN_PLACEHOLDER,
    token_type: "single_scan_in_store",
    single_use: true,
    reward_id: input.reward_id,
    member_id: memberId,
    channel,
    ...(locationId !== undefined ? { location_id: locationId } : {}),
    issued_at: issuedAt,
    expires_at: expiresAt,
    ttl_seconds: ttlSeconds,
    idempotency_key_pattern: `in-store-scan:${locationId ?? "{location_id}"}:{pos_check_id}:{token_nonce}`,
    mutual_exclusion: {
      protocol_reserve_endpoint: "POST /lip/v1/redemptions/reserve",
      conflict_policy: "reject_if_reserved_online"
    },
    artifact_mapping: {
      type: "qr_code",
      value: REDACTED_TOKEN_PLACEHOLDER
    }
  };

  return [
    "PREVIEW ONLY — nothing was generated, reserved, issued, saved, or sent. No API call was made.",
    ...(replacedSessionRef
      ? [`Note: the session reference was replaced with placeholder member_id "${PREVIEW_MEMBER_PLACEHOLDER}" (session references are not API member IDs).`]
      : []),
    "",
    "## Protocol constraint checks (local schema validation only — no server lookup)",
    `- reward_id (IdSchema): ${rewardIdCheck.ok ? "[pass] valid" : `[fail] ${formatIssues(rewardIdCheck.issues)}`}`,
    `- member_id (IdSchema): ${memberIdCheck.ok ? "[pass] valid" : `[fail] ${formatIssues(memberIdCheck.issues)}`}`,
    ...(locationIdCheck !== undefined
      ? [`- location_id (IdSchema): ${locationIdCheck.ok ? "[pass] valid" : `[fail] ${formatIssues(locationIdCheck.issues)}`}`]
      : []),
    `- channel (${channel}) vs OrderChannelSchema: ${
      channelCheck.ok
        ? "[pass] valid OrderChannel literal"
        : `[note] "${channel}" is not a literal in OrderChannelSchema; map to "counter", "kiosk", or "other" when calling POST /lip/v1/redemptions/reserve`
    }`,
    `- artifact placeholder (IssuedRewardArtifactSchema): ${artifactCheck.ok ? "[pass] valid shape" : `[fail] ${formatIssues(artifactCheck.issues)}`}`,
    `- ttl_seconds: [pass] ${ttlSeconds}s (within short-lived ${MIN_TTL_SECONDS}–${MAX_TTL_SECONDS}s window)`,
    "",
    "## Recommended short-lived token contract (placeholder token only)",
    "```json",
    JSON.stringify(contract, null, 2),
    "```",
    "",
    "## Guardrails checklist",
    "- Single-use atomic consumption: consume the token via compare-and-swap / row lock and reject replays with HTTP 409 Conflict.",
    "- Channel-scoped: accept this token only on in-store channels (counter, in_store, kiosk); reject on web, mobile, delivery, or third_party.",
    "- Mutual exclusion against online POST /lip/v1/redemptions/reserve: reject an in-store scan when an active status=\"reserved\" hold already exists for the issued_reward_id, and reject online reserve while an in-store scan lock is active.",
    "- Idempotency key pattern: use `in-store-scan:{location_id}:{pos_check_id}:{token_nonce}` (RequestContext.idempotency_key requires 8–255 characters).",
    `- Automatic TTL expiry: expire unused tokens after ${ttlSeconds}s (${MIN_TTL_SECONDS}–${MAX_TTL_SECONDS}s); never expose long-lived static coupon codes as rotating single-scan tokens.`,
    "",
    "## Protocol boundary note",
    "OpenRegulars `/lip/v1` supports `issued-rewards` (with static `code`/`qr_code` artifacts on IssuedRewardSchema) and `redemptions/reserve` + `capture` + `reverse` (using `reservation_ttl_seconds`), and RedemptionReservationSchema does not currently store `channel`. Short-lived rotating single-scan tokens live in your BFF/POS adapter layer rather than core protocol today.",
    "",
    "Reminder: PREVIEW ONLY — nothing was generated, reserved, issued, saved, or sent."
  ].join("\n");
}

/** Read-only in-store redemption conflict checker and single-scan token spec preview tools. */
export function registerInStoreCodeTools(
  server: McpServer,
  options: InStoreCodeToolOptions,
  loadSnapshot: () => Promise<GuestSnapshot>
): void {
  server.registerTool(
    "lip_check_redemption_conflicts",
    {
      description: `Inspect one guest's issued rewards and reservations to separate rewards reserved for online checkout (do NOT scan in-store) from rewards available for in-store scan and past-due stuck holds needing release/reconciliation in Admin. Read-only; never leaks raw coupon/QR values, member IDs, issued reward IDs, free-text cancellation reasons, or unshared contact details. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({
        guest: z.string().max(200).describe("A reference from lip_guests_worth_a_look or lip_guest, or a first name")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ guest }) => text(checkRedemptionConflicts(await loadSnapshot(), guest, options))
  );

  server.registerTool(
    "lip_preview_in_store_token",
    {
      description: "Build a read-only preview contract for short-lived, single-use in-store redemption codes separated from online POST /lip/v1/redemptions/reserve holds. Uses a redacted placeholder token and never generates a live secret, reserves a reward, issues anything, or calls the server.",
      inputSchema: z.object({
        reward_id: z.string().min(1).max(128).describe("Reward ID from the program catalog (e.g. free-coffee)"),
        ttl_seconds: z.number().int().min(MIN_TTL_SECONDS).max(MAX_TTL_SECONDS).optional()
          .describe(`Short-lived token TTL in seconds (${MIN_TTL_SECONDS}–${MAX_TTL_SECONDS}, defaults to ${DEFAULT_TTL_SECONDS})`),
        channel: z.enum(IN_STORE_CHANNELS).optional()
          .describe("In-store redemption channel: counter, in_store, or kiosk (defaults to counter)"),
        location_id: z.string().min(1).max(128).optional()
          .describe("Optional location ID scoping the in-store token"),
        guest_ref_or_placeholder: z.string().max(128).optional()
          .describe("Optional placeholder member_id for the example contract (session references are replaced with a placeholder)")
      }),
      annotations: { readOnlyHint: true }
    },
    async (input) => text(previewInStoreToken(input))
  );
}
