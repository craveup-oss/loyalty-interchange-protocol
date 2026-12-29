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
const SESSION_REF_GLOBAL = /guest-[0-9a-f]{16}/gi;
const FORMATTED_PHONE_PATTERN = /(?<!\d)(?:\+?1[-._:\s]?)?(?:\(\d{3}\)[-._:\s]?|\d{3}[-._:\s])\d{3}[-._:\s]\d{4}(?!\d)/g;
const EMAIL_SUBSTRING = /[^\s@]+@[^\s@]+/g;
const WHERE_RESULTS_GO = "Results go to the AI app you use and to whoever runs it.";
const OMITTED_FOOTER =
  "Read-only: no rewards were reserved, released, redeemed, or cancelled. Known member IDs (length >= 4 as substrings, shorter on token boundaries), issued reward IDs, email-like substrings, and formatted phone patterns are redacted outside exact catalog reward_ids; coupon/QR values and unformatted phone numbers stripped during snapshot parsing cannot be matched inside arbitrary order/location/reward ID text.";

const IN_STORE_CHANNELS = ["counter", "in_store", "kiosk"] as const;
export type InStoreChannel = (typeof IN_STORE_CHANNELS)[number];

export interface InStoreCodeToolOptions {
  shareContactDetails: boolean;
  refs: GuestRefs;
}

type ReservationRecord = NonNullable<GuestSnapshot["reservations"]>[number];
type IssuedRewardRecord = GuestSnapshot["issued_rewards"][number];
type Bucket =
  | "past_due_reservation"
  | "reserved_online"
  | "unverified"
  | "available_in_store"
  | "unavailable"
  | "inactive";

interface ClassifiedItem {
  bucket: Bucket;
  priority: 0 | 1 | 2 | 3 | 4 | 5;
  sortTime: number;
  sortKey: string;
  rawRewardId?: string | undefined;
  rawOrderId?: string | undefined;
  rawLocationId?: string | undefined;
  render(redact: IdRedactor): string;
}

type IdRedactor = (value: string, options?: { maxLen?: number; isRewardId?: boolean }) => string;

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });
const count = (amount: number, one: string, many: string) =>
  `${new Intl.NumberFormat("en-US").format(amount)} ${amount === 1 ? one : many}`;

function dateOf(value: string | Date): string {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(parsed)) return "unknown date";
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(parsed));
}

function utcTimestamp(value: string | Date): string {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(parsed)) return "unknown time";
  return new Date(parsed).toISOString().replace("T", " ").replace(/\.000Z$/, " UTC").replace(/Z$/, " UTC");
}

function inertId(value: string): string {
  return plainText(value).replace(/\p{Pd}/gu, "-").replace(/</g, "‹").replace(/>/g, "›");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateId(value: string, maxLen: number): string {
  const chars = [...value];
  return chars.length > maxLen ? `${chars.slice(0, maxLen).join("")}…` : value;
}

function isPastDue(expiresAt: string | undefined, nowMs: number): boolean {
  return expiresAt !== undefined && Date.parse(expiresAt) <= nowMs;
}

/**
 * Builds a single redactor for ONLY the sensitive tokens that actually appear in
 * the capped rows, avoiding O(members × rows) regex compilation on large snapshots.
 */
function buildTargetedRedactor(
  snapshot: GuestSnapshot,
  shownItems: ClassifiedItem[],
  exactCatalogIds: Set<string>
): IdRedactor {
  const rawParts: string[] = [];
  for (const item of shownItems) {
    if (item.rawRewardId && !exactCatalogIds.has(item.rawRewardId)) rawParts.push(inertId(item.rawRewardId));
    if (item.rawOrderId) rawParts.push(inertId(item.rawOrderId));
    if (item.rawLocationId) rawParts.push(inertId(item.rawLocationId));
  }
  const haystack = rawParts.join("\0").toLowerCase();
  if (!haystack) {
    return (value, opts) => {
      const flat = inertId(value);
      return opts?.maxLen ? truncateId(flat, opts.maxLen) : flat;
    };
  }

  const candidates = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value) return;
    candidates.add(value);
    const flat = inertId(value);
    if (flat) candidates.add(flat);
  };

  for (const { member } of snapshot.members) {
    add(member.member_id);
    if (typeof member.attributes?.phone === "string") add(member.attributes.phone);
    if (typeof member.attributes?.email === "string") add(member.attributes.email);
  }
  for (const reward of snapshot.issued_rewards) {
    add(reward.member_id);
    add(reward.issued_reward_id);
  }
  for (const reservation of snapshot.reservations ?? []) {
    add(reservation.member_id);
    add(reservation.issued_reward_id);
  }
  for (const profile of snapshot.customer_data.profiles) {
    add(profile.member_id);
    add(profile.phone);
    add(profile.email);
  }

  const matched = [...candidates]
    .filter((token) => token.length > 0 && haystack.includes(token.toLowerCase()))
    .sort((left, right) => right.length - left.length);

  const compiled = matched.map((token) => ({
    isLong: token.length >= 4,
    pattern: token.length >= 4
      ? new RegExp(escapeRegExp(token), "gi")
      : new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(token)}(?=$|[^A-Za-z0-9])`, "gi")
  }));

  return (value: string, opts): string => {
    if (opts?.isRewardId && exactCatalogIds.has(value)) return inertId(value);
    let result = inertId(value);
    for (const { isLong, pattern } of compiled) {
      result = result.replace(pattern, (_match, prefix?: string) =>
        isLong ? "[redacted]" : `${prefix ?? ""}[redacted]`
      );
    }
    result = result.replace(EMAIL_SUBSTRING, "[redacted]");
    result = result.replace(FORMATTED_PHONE_PATTERN, "[redacted]");
    return opts?.maxLen ? truncateId(result, opts.maxLen) : result;
  };
}

function formatReservationMeta(
  reservation: ReservationRecord,
  nowMs: number,
  redact: IdRedactor
): string[] {
  const parts: string[] = [];
  if (reservation.order_id) parts.push(`order: ${redact(reservation.order_id, { maxLen: LONGEST_ID })}`);
  if (reservation.location_id) parts.push(`location: ${redact(reservation.location_id, { maxLen: LONGEST_ID })}`);
  if (reservation.created_at) parts.push(`held since ${utcTimestamp(reservation.created_at)}`);
  if (reservation.expires_at) {
    parts.push(
      isPastDue(reservation.expires_at, nowMs)
        ? `hold expired ${utcTimestamp(reservation.expires_at)} (overdue — engine expires overdue holds automatically; refresh snapshot or investigate if it persists)`
        : `hold expires ${utcTimestamp(reservation.expires_at)}`
    );
  } else {
    parts.push("hold expiry not available in this snapshot");
  }
  return parts;
}

function formatArtifact(reward: IssuedRewardRecord): string {
  return reward.artifact ? `artifact: ${reward.artifact.type} (value hidden)` : "artifact: none";
}

function pickPrimaryHold(holds: ReservationRecord[], nowMs: number): {
  primary: ReservationRecord;
  liveCount: number;
  overdueCount: number;
} {
  const live = holds.filter((hold) => !isPastDue(hold.expires_at, nowMs));
  const overdue = holds.filter((hold) => isPastDue(hold.expires_at, nowMs));
  const byExpiry = (left: ReservationRecord, right: ReservationRecord) => {
    const leftExp = left.expires_at ? Date.parse(left.expires_at) : Number.POSITIVE_INFINITY;
    const rightExp = right.expires_at ? Date.parse(right.expires_at) : Number.POSITIVE_INFINITY;
    return leftExp - rightExp;
  };
  // Live holds must never be shadowed by an overdue hold.
  const primary = live.length > 0 ? [...live].sort(byExpiry)[0]! : [...overdue].sort(byExpiry)[0]!;
  return { primary, liveCount: live.length, overdueCount: overdue.length };
}

/**
 * Inspects one guest's issued rewards and reservations to separate online checkout
 * holds and overdue reservations from rewards ready for in-store scan.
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
  const accountActive = !erased && guest.status === "active";
  const guestLabel = erased
    ? `No name on record (reference ${options.refs.refFor(guest.memberId)})`
    : labelOf(guest, options);

  const rewardsById = new Map(snapshot.program.rewards.map((reward) => [reward.reward_id, reward]));
  const exactCatalogIds = new Set(rewardsById.keys());
  const reservationsMissing = snapshot.reservations === undefined;
  const reservations = snapshot.reservations ?? [];
  const activeReservationsByIssuedId = new Map<string, ReservationRecord[]>();
  const standaloneGuestHolds: ReservationRecord[] = [];
  const historicalReservationCounts = { captured: 0, reversed: 0, expired: 0, other: 0 };
  let unattributableActiveHoldCount = 0;

  const allKnownIssuedIds = new Set<string>();
  for (const reward of snapshot.issued_rewards) {
    if (reward.issued_reward_id) allKnownIssuedIds.add(reward.issued_reward_id);
  }

  const guestRewards = snapshot.issued_rewards.filter((reward) => reward.member_id === guest.memberId);
  const guestIssuedRewardMap = new Map(
    guestRewards
      .filter((reward): reward is IssuedRewardRecord & { issued_reward_id: string } => Boolean(reward.issued_reward_id))
      .map((reward) => [reward.issued_reward_id, reward])
  );

  for (const reservation of reservations) {
    const belongsToGuest = reservation.member_id === guest.memberId;
    const matchesGuestIssued = reservation.issued_reward_id !== undefined && guestIssuedRewardMap.has(reservation.issued_reward_id);
    if (!belongsToGuest && !matchesGuestIssued) {
      if (
        reservation.status === "reserved" &&
        (!reservation.member_id
          ? (reservation.issued_reward_id === undefined || !allKnownIssuedIds.has(reservation.issued_reward_id))
          : (reservation.issued_reward_id !== undefined && !allKnownIssuedIds.has(reservation.issued_reward_id)))
      ) {
        unattributableActiveHoldCount += 1;
      }
      continue;
    }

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
    const catalogReward = rewardsById.get(reward.reward_id);
    const inCatalog = catalogReward !== undefined;
    const title = catalogReward?.name ?? "Reward";
    const holds = reward.issued_reward_id ? activeReservationsByIssuedId.get(reward.issued_reward_id) : undefined;

    if (holds && holds.length > 0 && reward.issued_reward_id) {
      handledIssuedHoldIds.add(reward.issued_reward_id);
      const { primary, liveCount, overdueCount } = pickPrimaryHold(holds, nowMs);
      const holdPastDue = liveCount === 0 && isPastDue(primary.expires_at, nowMs);
      const rewardPastDue = isPastDue(reward.expires_at, nowMs);
      const mismatchNote = reward.status !== "issued"
        ? `reward state mismatch (issued reward is ${inert(reward.status)} while reservation is still reserved)`
        : undefined;
      const bucket: Bucket = holdPastDue ? "past_due_reservation" : "reserved_online";
      const tag = holdPastDue ? "[past-due hold]" : "[reserved online — do NOT scan in-store]";
      items.push({
        bucket,
        priority: holdPastDue ? 0 : 1,
        sortTime: primary.expires_at ? Date.parse(primary.expires_at) : Number.POSITIVE_INFINITY,
        sortKey: reward.reward_id,
        rawRewardId: reward.reward_id,
        rawOrderId: primary.order_id,
        rawLocationId: primary.location_id,
        render: (redact) => {
          const details = [
            formatArtifact(reward),
            ...(holds.length > 1
              ? [`${count(holds.length, "active reservation", "active reservations")} on this reward (${liveCount} live, ${overdueCount} overdue)`]
              : []),
            ...(mismatchNote ? [mismatchNote] : []),
            ...(rewardPastDue ? [`reward expiry passed ${dateOf(reward.expires_at!)}, still held by reservation`] : []),
            ...formatReservationMeta(primary, nowMs, redact)
          ];
          return `- ${tag} ${title} (reward_id: ${redact(reward.reward_id, { isRewardId: true })}) — ${details.join("; ")}`;
        }
      });
      continue;
    }

    if (reward.status === "issued" && !isPastDue(reward.expires_at, nowMs)) {
      if (!accountActive) {
        const reason = erased ? "erased" : inert(guest.status);
        items.push({
          bucket: "unavailable",
          priority: 4,
          sortTime: -(reward.issued_at ? Date.parse(reward.issued_at) : 0),
          sortKey: reward.reward_id,
          rawRewardId: reward.reward_id,
          render: (redact) => {
            const details = [
              "member_not_active",
              formatArtifact(reward),
              ...(reward.issued_at ? [`issued ${dateOf(reward.issued_at)}`] : []),
              ...(reward.expires_at ? [`expires ${dateOf(reward.expires_at)}`] : [])
            ];
            return `- [blocked — account ${reason}] ${title} (reward_id: ${redact(reward.reward_id, { isRewardId: true })}) — ${details.join("; ")}`;
          }
        });
        continue;
      }

      if (!inCatalog) {
        items.push({
          bucket: "unavailable",
          priority: 4,
          sortTime: -(reward.issued_at ? Date.parse(reward.issued_at) : 0),
          sortKey: reward.reward_id,
          rawRewardId: reward.reward_id,
          render: (redact) => {
            const details = [
              "reward not in active program catalog",
              formatArtifact(reward),
              ...(reward.issued_at ? [`issued ${dateOf(reward.issued_at)}`] : []),
              ...(reward.expires_at ? [`expires ${dateOf(reward.expires_at)}`] : [])
            ];
            return `- [blocked — reward_not_found] ${title} (reward_id: ${redact(reward.reward_id, { isRewardId: true })}) — ${details.join("; ")}`;
          }
        });
        continue;
      }

      const windowCheck = (() => {
        if (catalogReward.available_from !== undefined) {
          const fromMs = Date.parse(catalogReward.available_from);
          if (!Number.isFinite(fromMs)) return { kind: "unverified" as const, detail: "invalid available_from date in snapshot" };
          if (nowMs < fromMs) return { kind: "blocked" as const, code: "not_yet_available", detail: `available from ${utcTimestamp(catalogReward.available_from)}` };
        }
        if (catalogReward.available_until !== undefined) {
          const untilMs = Date.parse(catalogReward.available_until);
          if (!Number.isFinite(untilMs)) return { kind: "unverified" as const, detail: "invalid available_until date in snapshot" };
          if (nowMs > untilMs) return { kind: "blocked" as const, code: "no_longer_available", detail: `availability ended ${utcTimestamp(catalogReward.available_until)}` };
        }
        return undefined;
      })();
      if (windowCheck?.kind === "blocked") {
        items.push({
          bucket: "unavailable",
          priority: 4,
          sortTime: -(reward.issued_at ? Date.parse(reward.issued_at) : 0),
          sortKey: reward.reward_id,
          rawRewardId: reward.reward_id,
          render: (redact) => {
            const details = [
              windowCheck.detail,
              formatArtifact(reward),
              ...(reward.issued_at ? [`issued ${dateOf(reward.issued_at)}`] : []),
              ...(reward.expires_at ? [`expires ${dateOf(reward.expires_at)}`] : [])
            ];
            return `- [blocked — ${windowCheck.code}] ${title} (reward_id: ${redact(reward.reward_id, { isRewardId: true })}) — ${details.join("; ")}`;
          }
        });
        continue;
      }
      if (windowCheck?.kind === "unverified") {
        items.push({
          bucket: "unverified",
          priority: 2,
          sortTime: -(reward.issued_at ? Date.parse(reward.issued_at) : 0),
          sortKey: reward.reward_id,
          rawRewardId: reward.reward_id,
          render: (redact) => {
            const details = [
              windowCheck.detail,
              formatArtifact(reward),
              ...(reward.issued_at ? [`issued ${dateOf(reward.issued_at)}`] : []),
              ...(reward.expires_at ? [`expires ${dateOf(reward.expires_at)}`] : [])
            ];
            return `- [unknown — cannot verify window] ${title} (reward_id: ${redact(reward.reward_id, { isRewardId: true })}) — ${details.join("; ")}`;
          }
        });
        continue;
      }

      if (reservationsMissing || !reward.issued_reward_id) {
        const why = reservationsMissing
          ? "reservations missing from snapshot"
          : "missing issued_reward_id — cannot check for active reservations";
        items.push({
          bucket: "unverified",
          priority: 2,
          sortTime: -(reward.issued_at ? Date.parse(reward.issued_at) : 0),
          sortKey: reward.reward_id,
          rawRewardId: reward.reward_id,
          render: (redact) => {
            const details = [
              why,
              formatArtifact(reward),
              ...(reward.issued_at ? [`issued ${dateOf(reward.issued_at)}`] : []),
              ...(reward.expires_at ? [`expires ${dateOf(reward.expires_at)}`] : [])
            ];
            return `- [unknown — cannot verify holds] ${title} (reward_id: ${redact(reward.reward_id, { isRewardId: true })}) — ${details.join("; ")}`;
          }
        });
        continue;
      }

      items.push({
        bucket: "available_in_store",
        priority: 3,
        sortTime: -(reward.issued_at ? Date.parse(reward.issued_at) : 0),
        sortKey: reward.reward_id,
        rawRewardId: reward.reward_id,
        render: (redact) => {
          const details = [
            formatArtifact(reward),
            ...(reward.issued_at ? [`issued ${dateOf(reward.issued_at)}`] : []),
            ...(reward.expires_at ? [`expires ${dateOf(reward.expires_at)}`] : [])
          ];
          return `- [ready in-store] ${title} (reward_id: ${redact(reward.reward_id, { isRewardId: true })}) — ${details.join("; ")}`;
        }
      });
      continue;
    }

    const effectiveStatus = reward.status === "issued" ? "expired"
      : reward.status === "redeemed" || reward.status === "expired" || reward.status === "cancelled"
        ? reward.status
        : inert(reward.status);
    const activityTime = reward.redeemed_at ?? reward.cancelled_at ?? reward.expires_at ?? reward.issued_at;
    items.push({
      bucket: "inactive",
      priority: 5,
      sortTime: -(activityTime ? Date.parse(activityTime) : 0),
      sortKey: reward.reward_id,
      rawRewardId: reward.reward_id,
      render: (redact) => {
        const details = [
          formatArtifact(reward),
          ...(reward.redeemed_at ? [`redeemed ${dateOf(reward.redeemed_at)}`] : []),
          ...(reward.cancelled_at ? [`cancelled ${dateOf(reward.cancelled_at)}`] : []),
          ...(effectiveStatus === "expired" && reward.expires_at ? [`expired ${dateOf(reward.expires_at)}`] : []),
          ...(reward.has_cancellation_reason ? ["cancellation reason on record"] : [])
        ];
        return `- [${effectiveStatus}] ${title} (reward_id: ${redact(reward.reward_id, { isRewardId: true })}) — ${details.join("; ")}`;
      }
    });
  }

  for (const [issuedRewardId, holds] of activeReservationsByIssuedId.entries()) {
    if (handledIssuedHoldIds.has(issuedRewardId)) continue;
    for (const hold of holds) {
      const holdPastDue = isPastDue(hold.expires_at, nowMs);
      const title = hold.reward_id ? (rewardsById.get(hold.reward_id)?.name ?? "Reward") : "Issued reward";
      items.push({
        bucket: holdPastDue ? "past_due_reservation" : "reserved_online",
        priority: holdPastDue ? 0 : 1,
        sortTime: hold.expires_at ? Date.parse(hold.expires_at) : Number.POSITIVE_INFINITY,
        sortKey: hold.reward_id ?? "unknown",
        rawRewardId: hold.reward_id,
        rawOrderId: hold.order_id,
        rawLocationId: hold.location_id,
        render: (redact) => {
          const details = [
            "no matching issued reward row on record for this guest",
            ...formatReservationMeta(hold, nowMs, redact)
          ];
          return `- ${holdPastDue ? "[past-due hold]" : "[reserved online — do NOT scan in-store]"} ${title} (reward_id: ${hold.reward_id ? redact(hold.reward_id, { isRewardId: true }) : "unknown"}) — ${details.join("; ")}`;
        }
      });
    }
  }

  for (const hold of standaloneGuestHolds) {
    const holdPastDue = isPastDue(hold.expires_at, nowMs);
    const title = hold.reward_id ? (rewardsById.get(hold.reward_id)?.name ?? "Reward") : "Reward";
    items.push({
      bucket: holdPastDue ? "past_due_reservation" : "reserved_online",
      priority: holdPastDue ? 0 : 1,
      sortTime: hold.expires_at ? Date.parse(hold.expires_at) : Number.POSITIVE_INFINITY,
      sortKey: hold.reward_id ?? "unknown",
      rawRewardId: hold.reward_id,
      rawOrderId: hold.order_id,
      rawLocationId: hold.location_id,
      render: (redact) => {
        const details = [
          "balance reservation (no issued coupon)",
          ...formatReservationMeta(hold, nowMs, redact)
        ];
        return `- ${holdPastDue ? "[past-due hold]" : "[reserved online — do NOT scan in-store]"} ${title} (reward_id: ${hold.reward_id ? redact(hold.reward_id, { isRewardId: true }) : "unknown"}) — ${details.join("; ")}`;
      }
    });
  }

  const bucketCounts: Record<Bucket, number> = {
    past_due_reservation: 0,
    reserved_online: 0,
    unverified: 0,
    available_in_store: 0,
    unavailable: 0,
    inactive: 0
  };
  for (const item of items) bucketCounts[item.bucket] += 1;

  items.sort((left, right) => {
    if (left.priority !== right.priority) return left.priority - right.priority;
    if (left.sortTime !== right.sortTime) return left.sortTime - right.sortTime;
    return left.sortKey.localeCompare(right.sortKey);
  });

  const shown = items.slice(0, MAX_ITEMS_SHOWN);
  const omittedCount = items.length - shown.length;
  const redact = buildTargetedRedactor(snapshot, shown, exactCatalogIds);

  const header = [
    `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, read-only redemption conflict check.\n`,
    ...caution,
    `Guest: ${guestLabel}`,
    `Account: ${inert(guest.status)}.${erased ? " Note: erased account; personal details are omitted." : ""}`
  ];

  const warnings: string[] = [];
  if (reservationsMissing) {
    warnings.push("Warning: Reservations data is missing from this snapshot; active online checkout holds cannot be verified.");
  }
  if (unattributableActiveHoldCount > 0) {
    warnings.push(`Warning: ${unattributableActiveHoldCount} active reservation(s) in this snapshot could not be attributed to a guest (missing member_id or unlinked issued_reward_id); verify holds before scanning in-store.`);
  }

  const hasHistoricalReservations =
    historicalReservationCounts.captured > 0 ||
    historicalReservationCounts.reversed > 0 ||
    historicalReservationCounts.expired > 0 ||
    historicalReservationCounts.other > 0;

  if (items.length === 0) {
    return [
      ...header,
      ...warnings,
      "No issued rewards or active reservations on record for this guest.",
      ...(hasHistoricalReservations
        ? [`Historical reservations (non-active): ${historicalReservationCounts.captured} captured, ${historicalReservationCounts.reversed} reversed, ${historicalReservationCounts.expired} expired.`]
        : []),
      OMITTED_FOOTER
    ].join("\n");
  }

  const sections: Array<{ bucket: Bucket; heading: string }> = [
    { bucket: "past_due_reservation", heading: "Past-due reservations (overdue holds — should expire automatically on next server check)" },
    { bucket: "reserved_online", heading: "Reserved for online checkout (do NOT scan in-store)" },
    { bucket: "unverified", heading: "Unverified (cannot check active holds from this snapshot)" },
    { bucket: "available_in_store", heading: "Available for in-store scan" },
    { bucket: "unavailable", heading: "Blocked / unavailable" },
    { bucket: "inactive", heading: "Redeemed, expired, or cancelled" }
  ];

  const summaryParts = [
    `${bucketCounts.past_due_reservation} past-due hold(s)`,
    `${bucketCounts.reserved_online} reserved online`,
    ...(bucketCounts.unverified > 0 ? [`${bucketCounts.unverified} unverified`] : []),
    `${bucketCounts.available_in_store} ready for in-store scan`,
    ...(bucketCounts.unavailable > 0 ? [`${bucketCounts.unavailable} blocked/unavailable`] : []),
    `${bucketCounts.inactive} redeemed/expired/cancelled`
  ];

  const body: string[] = [
    ...header,
    `Summary: ${summaryParts.join(", ")}.`,
    ...warnings,
    ...(bucketCounts.past_due_reservation > 0 || bucketCounts.reserved_online > 0
      ? ["Note: OpenRegulars RedemptionReservation records do not store channel, so any active reservation is treated as a possible online-checkout conflict."]
      : [])
  ];

  for (const { bucket, heading } of sections) {
    const rows = shown.filter((item) => item.bucket === bucket);
    if (rows.length === 0) continue;
    body.push("", `## ${heading}`, ...rows.map((row) => row.render(redact)));
  }

  if (hasHistoricalReservations) {
    body.push(
      "",
      `Historical reservations (non-active): ${historicalReservationCounts.captured} captured, ${historicalReservationCounts.reversed} reversed, ${historicalReservationCounts.expired} expired${historicalReservationCounts.other > 0 ? `, ${historicalReservationCounts.other} other` : ""}.`
    );
  }

  if (omittedCount > 0) {
    body.push(`...and ${count(omittedCount, "more item", "more items")} omitted (showing ${MAX_ITEMS_SHOWN}, prioritizing overdue holds, active online reservations, and unverified items first).`);
  }

  body.push(OMITTED_FOOTER);
  return body.join("\n");
}

function formatIssues(issues: Array<{ path: string; message: string; keyword: string }>): string {
  return issues.map((issue) => `${issue.path || "/"} ${issue.message} (${issue.keyword})`).join("; ");
}

function scrubSessionRefs(value: string, replacement: string): { text: string; replaced: boolean } {
  let replaced = false;
  const text = value.replace(SESSION_REF_GLOBAL, () => {
    replaced = true;
    return replacement;
  });
  return { text, replaced };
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

  const rewardScrub = scrubSessionRefs(plainText(input.reward_id), "redacted-session-ref");
  const rawMember = input.guest_ref_or_placeholder ? plainText(input.guest_ref_or_placeholder) : undefined;
  const memberScrub = rawMember ? scrubSessionRefs(rawMember, PREVIEW_MEMBER_PLACEHOLDER) : undefined;
  const exactSessionRef = rawMember !== undefined && isGuestRef(rawMember.toLowerCase());
  const memberIdCandidate = !memberScrub || exactSessionRef ? PREVIEW_MEMBER_PLACEHOLDER : memberScrub.text;
  const locationScrub = input.location_id !== undefined
    ? scrubSessionRefs(plainText(input.location_id), "redacted-session-ref")
    : undefined;
  const replacedSessionRef = Boolean(
    rewardScrub.replaced || memberScrub?.replaced || locationScrub?.replaced || exactSessionRef
  );

  const rewardIdCheck = validate(IdSchema, rewardScrub.text);
  const memberIdCheck = validate(IdSchema, memberIdCandidate);
  const locationIdCheck = locationScrub !== undefined ? validate(IdSchema, locationScrub.text) : undefined;
  const channelCheck = validate(OrderChannelSchema, channel);
  const artifactCheck = validate(IssuedRewardArtifactSchema, {
    type: "qr_code",
    value: REDACTED_TOKEN_PLACEHOLDER
  });

  const safeRewardId = rewardIdCheck.ok ? rewardScrub.text : "<INVALID_REWARD_ID_OMITTED>";
  const safeMemberId = memberIdCheck.ok ? memberIdCandidate : "<INVALID_MEMBER_ID_OMITTED>";
  const safeLocationId = locationScrub === undefined
    ? undefined
    : locationIdCheck?.ok
      ? locationScrub.text
      : "<INVALID_LOCATION_ID_OMITTED>";

  const contract = {
    token: REDACTED_TOKEN_PLACEHOLDER,
    token_type: "single_scan_in_store",
    single_use: true,
    reward_id: safeRewardId,
    member_id: safeMemberId,
    channel,
    ...(safeLocationId !== undefined ? { location_id: safeLocationId } : {}),
    issued_at: issuedAt,
    expires_at: expiresAt,
    ttl_seconds: ttlSeconds,
    idempotency_key_pattern: `in-store-scan:${safeLocationId ?? "{location_id}"}:{pos_check_id}:{token_nonce}`,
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
      ? [`Note: one or more session references were replaced with safe placeholders (session references are not API IDs).`]
      : []),
    "",
    "## Protocol constraint checks (local schema validation only — no server lookup)",
    `- reward_id (IdSchema): ${rewardIdCheck.ok ? "[pass] valid" : `[fail] ${formatIssues(rewardIdCheck.issues)} (raw value omitted)`}`,
    `- member_id (IdSchema): ${memberIdCheck.ok ? "[pass] valid" : `[fail] ${formatIssues(memberIdCheck.issues)} (raw value omitted)`}`,
    ...(locationIdCheck !== undefined
      ? [`- location_id (IdSchema): ${locationIdCheck.ok ? "[pass] valid" : `[fail] ${formatIssues(locationIdCheck.issues)} (raw value omitted)`}`]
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
      description: `Inspect one guest's issued rewards and reservations to separate rewards reserved for online checkout (do NOT scan in-store) from rewards available for in-store scan, unverified/blocked rewards, and overdue holds. Read-only; known member IDs and issued reward IDs are omitted/redacted, and coupon/QR values are stripped during snapshot parsing. ${WHERE_RESULTS_GO}`,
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
