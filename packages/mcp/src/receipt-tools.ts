import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { amountOf } from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, inert } from "./guest-text.js";
import {
  ORDER_CHANNELS,
  buildActivityIndex,
  collectOrderActivity,
  estimateUnitAmount,
  findNearOrderIds,
  formatDeltas,
  formatMoney,
  guestLabel,
  isErased,
  knownMemberIdsOf,
  normalizeForInert,
  redactMemberIds,
  resolveMember,
  truncateId,
  unitDeltas,
  type OrderMember,
  type OrderSnapshot,
  type OrderToolOptions
} from "./order-tools.js";
import { plainText } from "./plain-text.js";

const DAY_MS = 86_400_000;
const CLOCK_SKEW_MS = 5 * 60_000;
const EAST_OF_UTC_MS = 14 * 60 * 60_000;
const WEST_OF_UTC_MS = 12 * 60 * 60_000;
const DEFAULT_MAX_AGE_DAYS = 30;
const DEFAULT_LOOKBACK_DAYS = 30;
const MAX_ANOMALY_ORDERS = 25;
const MAX_MANUAL_CREDITS_SHOWN = 5;

const ISO_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/i;

const READ_ONLY_REMINDER =
  "Read-only check: no points were credited and nothing was modified. " +
  "There is no manual-adjustment form in Admin UI today; after verifying the physical or POS receipt, " +
  "apply any manual adjustment via POST /lip/v1/ledger/manual-adjustments and include the order_id in the reason.";

const count = (amount: number, one: string, many: string) =>
  `${new Intl.NumberFormat("en-US").format(amount)} ${amount === 1 ? one : many}`;

export interface CheckReceiptClaimInput {
  order_id: string;
  eligible_spend_minor_units: number;
  channel: (typeof ORDER_CHANNELS)[number];
  occurred_at: string;
  location_id?: string | undefined;
  guest?: string | undefined;
  max_age_days?: number | undefined;
}

export interface SummarizeUnlinkedOrdersInput {
  days?: number | undefined;
  guest?: string | undefined;
}

interface ParsedIsoDate {
  ms: number;
  dateOnly: boolean;
  normalized: string;
}

function validCalendarDate(year: number, month: number, day: number): boolean {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function parseStrictIsoDate(value: string): ParsedIsoDate | undefined {
  const trimmed = plainText(value);
  const dateOnlyMatch = ISO_DATE_ONLY.exec(trimmed);
  if (dateOnlyMatch) {
    const [, y, m, d] = dateOnlyMatch;
    const year = Number(y);
    const month = Number(m);
    const day = Number(d);
    if (!validCalendarDate(year, month, day)) return undefined;
    const ms = Date.UTC(year, month - 1, day);
    return { ms, dateOnly: true, normalized: new Date(ms).toISOString() };
  }
  const dateTimeMatch = ISO_DATE_TIME.exec(trimmed);
  if (dateTimeMatch) {
    const [, y, m, d, hh, mm, ss = "00", tz] = dateTimeMatch;
    const year = Number(y);
    const month = Number(m);
    const day = Number(d);
    const hour = Number(hh);
    const minute = Number(mm);
    const second = Number(ss);
    if (!validCalendarDate(year, month, day)) return undefined;
    if (hour > 23 || minute > 59 || second > 59) return undefined;
    if (tz!.toUpperCase() !== "Z") {
      const sign = tz!.slice(0, 1) === "-" ? -1 : 1;
      const tzh = Number(tz!.slice(1, 3));
      const tzm = Number(tz!.slice(4, 6));
      if (tzh > 23 || tzm > 59) return undefined;
      const offsetMinutes = sign * (tzh * 60 + tzm);
      if (offsetMinutes < -12 * 60 || offsetMinutes > 14 * 60) return undefined;
    }
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return undefined;
    return { ms, dateOnly: false, normalized: new Date(ms).toISOString() };
  }
  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeForOrderScan(value: string): string {
  return plainText(value)
    .replace(/[\p{Pd}\u2212]/gu, "-")
    .replace(/[\s-]+/g, "-")
    .toLowerCase();
}

function buildOrderReferenceRegex(orderId: string): RegExp | undefined {
  const core = normalizeForOrderScan(orderId).replace(/^[#\s-]+/, "").replace(/[\s-]+/g, "");
  if (!core) return undefined;
  const pattern = [...core].map(escapeRegExp).join("-?");
  return new RegExp(`(?:^|[^a-z0-9])#*${pattern}(?=$|[^a-z0-9])`, "i");
}

function makeSafeId(snapshot: OrderSnapshot): (value: string) => string {
  const knownMemberIds = knownMemberIdsOf(snapshot);
  return (value: string) => truncateId(redactMemberIds(normalizeForInert(value), knownMemberIds));
}

function hasPositiveDelta(totals: Map<string, bigint>): boolean {
  for (const delta of totals.values()) {
    if (delta > 0n) return true;
  }
  return false;
}

function formatAgeDays(ms: number): string {
  const days = ms / DAY_MS;
  return days < 1 ? "< 1 day" : `${Math.floor(days)} day${Math.floor(days) === 1 ? "" : "s"}`;
}

function isRedemptionReversal(
  entry: OrderSnapshot["ledger"][number],
  entryById: Map<string, OrderSnapshot["ledger"][number]>
): boolean {
  if (entry.operation !== "reversal") return false;
  if (entry.reservation_id !== undefined) return true;
  if (entry.classification?.toLowerCase().includes("redemption")) return true;
  const visited = new Set<string>();
  let current: OrderSnapshot["ledger"][number] | undefined = entry;
  while (current && !visited.has(current.entry_id)) {
    visited.add(current.entry_id);
    if (!current.related_entry_id) break;
    const parent = entryById.get(current.related_entry_id);
    if (!parent) break;
    if (parent.operation === "redemption") return true;
    current = parent;
  }
  return false;
}

/** Read-only validator for a candidate missed-purchase receipt claim. */
export function checkReceiptClaim(
  snapshot: OrderSnapshot,
  input: CheckReceiptClaimInput,
  options: OrderToolOptions
): string {
  const safeId = makeSafeId(snapshot);
  const wantedOrderId = plainText(input.order_id);
  const displayOrderId = wantedOrderId ? safeId(wantedOrderId) : "(empty)";
  const wantedLocationId = input.location_id !== undefined ? plainText(input.location_id) : undefined;
  const maxAgeDays = input.max_age_days ?? DEFAULT_MAX_AGE_DAYS;
  const now = Date.parse(snapshot.generated_at);

  const activeProgram = snapshot.program_management?.active_program;
  const currency = snapshot.program.currency ?? activeProgram?.currency;
  const earning = snapshot.program.earning;
  const defaultUnit = earning.rate.unit;
  const eligibleChannels = earning.eligible_channels ?? activeProgram?.earning_policy?.eligible_channels;
  const minSpendMinor = earning.minimum_eligible_spend?.amount ?? activeProgram?.earning_policy?.minimum_eligible_spend_minor_units;
  const minSpendCurrency = earning.minimum_eligible_spend?.currency ?? currency;
  // active_program is authoritative: if present without membership_policy, fail closed with no plans.
  const membershipPolicy = activeProgram
    ? (activeProgram.membership_policy ?? { plans: [] })
    : (snapshot.program.metadata?.membership ?? snapshot.program.metadata?.membership_policy);
  const exclusions = earning.exclusions ?? (activeProgram?.earning_policy ? {
    product_ids: activeProgram.earning_policy.excluded_product_ids,
    category_ids: activeProgram.earning_policy.excluded_category_ids,
    tags: activeProgram.earning_policy.excluded_tags,
    line_kinds: activeProgram.earning_policy.excluded_line_kinds
  } : undefined);

  const rejections: string[] = [];
  const verifications: string[] = [];
  let alreadyPosted = false;

  if (!wantedOrderId) rejections.push("empty_order_id");

  // 1. Duplicate check (exact order_id, linked chains, near-identical IDs, and manual credit references)
  const index = buildActivityIndex(snapshot);
  const membersById = new Map(snapshot.members.map((entry) => [entry.member.member_id, entry]));
  const profilesById = new Map(snapshot.customer_data.profiles.map((profile) => [profile.member_id, profile]));
  const matched = wantedOrderId ? collectOrderActivity(index, wantedOrderId) : { entries: [], reservations: [] };
  const nearOrderIds = wantedOrderId ? findNearOrderIds(index, wantedOrderId) : [];
  const orderRefRegex = wantedOrderId ? buildOrderReferenceRegex(wantedOrderId) : undefined;
  const matchedManuals: Array<{ entry: OrderSnapshot["ledger"][number]; matchedIn: string[] }> = [];
  if (orderRefRegex) {
    const matchedIds = new Set(matched.entries.map((entry) => entry.entry_id));
    for (const entry of snapshot.ledger) {
      if (entry.operation !== "manual" || matchedIds.has(entry.entry_id)) continue;
      const matchedIn: string[] = [];
      if (entry.adjustment_id && orderRefRegex.test(normalizeForOrderScan(entry.adjustment_id))) {
        matchedIn.push("adjustment_id");
      }
      if (entry.reason && orderRefRegex.test(normalizeForOrderScan(entry.reason))) {
        matchedIn.push("reason");
      }
      if (matchedIn.length > 0) matchedManuals.push({ entry, matchedIn });
    }
  }

  const duplicateLines: string[] = [];
  if (!wantedOrderId) {
    duplicateLines.push("Duplicate check: SKIPPED (empty order_id).");
  } else if (matched.entries.length === 0 && matched.reservations.length === 0 && nearOrderIds.length === 0 && matchedManuals.length === 0) {
    duplicateLines.push(
      `Duplicate check: PASS (no existing ledger entries, reservations, near-identical order IDs, or referencing manual credits match order ${displayOrderId}). ` +
      "Note: manual credits without an order_id reference cannot be detected automatically — include the order_id in the manual adjustment reason."
    );
  } else {
    if (matched.entries.length > 0 || matched.reservations.length > 0) {
      const accrualEntries = matched.entries.filter((entry) => entry.operation === "accrual");
      const adjustmentEntries = matched.entries.filter((entry) => entry.operation === "adjustment");
      const redemptionEntries = matched.entries.filter((entry) => entry.operation === "redemption");
      const redemptionReversalEntries = matched.entries.filter((entry) => isRedemptionReversal(entry, index.entryById));
      const earningReversalEntries = matched.entries.filter(
        (entry) => entry.operation === "reversal" && !isRedemptionReversal(entry, index.entryById)
      );
      const reversedReservations = matched.reservations.filter((reservation) => reservation.status === "reversed");
      const earnedEntries = [...accrualEntries, ...adjustmentEntries, ...earningReversalEntries];
      const allDeltas = unitDeltas(matched.entries, defaultUnit);
      const earnedDeltas = unitDeltas(earnedEntries, defaultUnit);
      const locationsSeen = [...new Set(matched.entries.map((entry) => entry.location_id).filter((id): id is string => Boolean(id)))];
      const safeLocations = locationsSeen.map((id) => safeId(id));

      const summaryParts = [
        count(matched.entries.length, "ledger entry", "ledger entries"),
        count(matched.reservations.length, "reservation", "reservations"),
        `net delta ${formatDeltas(allDeltas)}`
      ];
      if (earningReversalEntries.length > 0 || reversedReservations.length > 0) {
        summaryParts.push(`reversals: ${count(earningReversalEntries.length, "entry", "entries")}, ${count(reversedReservations.length, "reversed reservation", "reversed reservations")}`);
      }
      if (redemptionReversalEntries.length > 0) {
        summaryParts.push(`redemption reversals: ${formatDeltas(unitDeltas(redemptionReversalEntries, defaultUnit))}`);
      }
      if (adjustmentEntries.length > 0) {
        summaryParts.push(`adjustments: ${count(adjustmentEntries.length, "entry", "entries")} (${formatDeltas(unitDeltas(adjustmentEntries, defaultUnit))})`);
      }
      if (redemptionEntries.length > 0) {
        summaryParts.push(`redemptions: ${count(redemptionEntries.length, "entry", "entries")} (${formatDeltas(unitDeltas(redemptionEntries, defaultUnit))})`);
      }
      if (accrualEntries.length > 0) {
        summaryParts.push(`accruals: ${formatDeltas(unitDeltas(accrualEntries, defaultUnit))}`);
      }
      if (locationsSeen.length > 0) {
        if (wantedLocationId) {
          const matchesLoc = locationsSeen.includes(wantedLocationId);
          summaryParts.push(
            matchesLoc
              ? `recorded location matches ${safeId(wantedLocationId)}`
              : `recorded location (${safeLocations.join(", ")}) differs from claimed location (${safeId(wantedLocationId)})`
          );
        } else {
          summaryParts.push(`recorded location: ${safeLocations.join(", ")}`);
        }
      }

      if (hasPositiveDelta(earnedDeltas)) {
        alreadyPosted = true;
        duplicateLines.push(
          `Duplicate check: FAIL — DO NOT CREDIT — already posted (${summaryParts.join("; ")}).`
        );
      } else if (earnedEntries.length > 0) {
        verifications.push("existing accrual or earning adjustment is zero-amount, reversed, or adjusted to zero/negative");
        duplicateLines.push(
          `Duplicate check: NEEDS VERIFICATION (order ${displayOrderId} already has earning activity that is zero-amount, reversed, or adjusted; verify reason before issuing any credit — ${summaryParts.join("; ")}).`
        );
      } else {
        verifications.push("existing redemption or reservation on order_id without earning delta");
        duplicateLines.push(
          `Duplicate check: NEEDS VERIFICATION (no positive earning delta found, but order ${displayOrderId} already has redemption/reservation activity — ${summaryParts.join("; ")}).`
        );
      }

      for (const entry of matched.entries.slice(0, 10)) {
        const unit = entry.unit ?? defaultUnit;
        const entryParts = [
          safeId(entry.entry_id),
          `operation: ${inert(entry.operation)}`,
          `amount: ${formatDeltas(unitDeltas([entry], unit))}`,
          `occurred_at: ${entry.occurred_at}`,
          ...(entry.location_id ? [`location: ${safeId(entry.location_id)}`] : [])
        ];
        duplicateLines.push(`  - ${entryParts.join(" | ")}`);
      }
      if (matched.entries.length > 10) {
        duplicateLines.push(`  - and ${matched.entries.length - 10} more ledger entries.`);
      }
    } else {
      duplicateLines.push(`Duplicate check: NEEDS VERIFICATION (no exact order_id match for ${displayOrderId}; review related matches below).`);
    }

    if (nearOrderIds.length > 0) {
      verifications.push("near-identical order_id already exists");
      duplicateLines.push(`Near-identical order IDs (${nearOrderIds.length}):`);
      for (const candidate of nearOrderIds.slice(0, 10)) {
        const activity = collectOrderActivity(index, candidate);
        duplicateLines.push(
          `  - ${safeId(candidate)} | ${count(activity.entries.length, "entry", "entries")}, ${count(activity.reservations.length, "reservation", "reservations")} | net delta: ${formatDeltas(unitDeltas(activity.entries, defaultUnit))} (inspect with lip_order_ledger)`
        );
      }
      if (nearOrderIds.length > 10) {
        duplicateLines.push(`  - and ${nearOrderIds.length - 10} more near-identical order IDs.`);
      }
    }

    if (matchedManuals.length > 0) {
      verifications.push("matching manual credit references this order_id");
      duplicateLines.push(`Manual credits referencing ${displayOrderId} (${matchedManuals.length}):`);
      for (const { entry, matchedIn } of matchedManuals.slice(0, 10)) {
        const unit = entry.unit ?? defaultUnit;
        const parts = [
          safeId(entry.entry_id),
          ...(entry.adjustment_id ? [`adjustment_id: ${safeId(entry.adjustment_id)}`] : []),
          `amount: ${formatDeltas(unitDeltas([entry], unit))}`,
          `occurred_at: ${entry.occurred_at}`,
          `matched in: ${matchedIn.join(", ")}`
        ];
        duplicateLines.push(`  - ${parts.join(" | ")}`);
      }
      if (matchedManuals.length > 10) {
        duplicateLines.push(`  - and ${matchedManuals.length - 10} more matching manual credits.`);
      }
    }
  }

  // 2. Timestamp window check
  const parsedDate = parseStrictIsoDate(input.occurred_at);
  let timestampLine: string;
  if (!parsedDate) {
    rejections.push("invalid_occurred_at");
    timestampLine = `Timestamp check: FAIL (invalid ISO-8601 date/time: "${safeId(input.occurred_at)}").`;
  } else {
    const ageMs = now - parsedDate.ms;
    const dateNote = parsedDate.dateOnly
      ? " (date-only input evaluated at midnight UTC 00:00:00Z; stores east/west of UTC may differ by ±1 day)"
      : "";
    const maxAgeMs = maxAgeDays * DAY_MS;
    if (parsedDate.dateOnly) {
      // A calendar date spans UTC+14 start (ms - 14h) through UTC-12 end (ms + 24h + 12h).
      const earliestMs = parsedDate.ms - EAST_OF_UTC_MS;
      const latestMs = parsedDate.ms + DAY_MS + WEST_OF_UTC_MS;
      if (earliestMs > now + CLOCK_SKEW_MS) {
        rejections.push("future_timestamp");
        timestampLine = `Timestamp check: FAIL (occurred_at ${parsedDate.normalized}${dateNote} is in the future in all timezones UTC+14..UTC-12 relative to ${snapshot.generated_at}).`;
      } else if (latestMs < now - maxAgeMs) {
        rejections.push("claim_too_old");
        timestampLine = `Timestamp check: FAIL (occurred_at ${parsedDate.normalized}${dateNote} is older than the ${maxAgeDays}-day claim window even in UTC-12 as of ${snapshot.generated_at}).`;
      } else if (parsedDate.ms > now + CLOCK_SKEW_MS) {
        verifications.push("date-only receipt is ahead of UTC midnight within UTC+14");
        timestampLine = `Timestamp check: NEEDS VERIFICATION (occurred_at ${parsedDate.normalized}${dateNote} is within 14 hours ahead of snapshot ${snapshot.generated_at} — may be today east of UTC; provide a full ISO-8601 timestamp with timezone offset to confirm).`;
      } else if (now - parsedDate.ms > maxAgeMs) {
        verifications.push("date-only receipt is on the claim-age boundary across UTC+14..UTC-12");
        timestampLine = `Timestamp check: NEEDS VERIFICATION (occurred_at ${parsedDate.normalized}${dateNote} is past ${maxAgeDays} days at midnight UTC, but some moments of that day in UTC+14..UTC-12 remain within ${maxAgeDays} days of ${snapshot.generated_at}; provide a full ISO-8601 timestamp with timezone offset to confirm).`;
      } else if (parsedDate.ms > now) {
        timestampLine = `Timestamp check: PASS (occurred_at ${parsedDate.normalized}${dateNote} is within the 5-minute clock-skew grace as of ${snapshot.generated_at}).`;
      } else {
        timestampLine = `Timestamp check: PASS (occurred_at ${parsedDate.normalized}${dateNote} is ${formatAgeDays(ageMs)} old, within the ${maxAgeDays}-day window as of ${snapshot.generated_at}).`;
      }
    } else if (parsedDate.ms > now + CLOCK_SKEW_MS) {
      rejections.push("future_timestamp");
      timestampLine = `Timestamp check: FAIL (occurred_at ${parsedDate.normalized}${dateNote} is in the future relative to ${snapshot.generated_at}, beyond the 5-minute clock-skew grace).`;
    } else if (ageMs > maxAgeMs) {
      rejections.push("claim_too_old");
      timestampLine = `Timestamp check: FAIL (occurred_at ${parsedDate.normalized}${dateNote} is ${formatAgeDays(ageMs)} old, exceeding the ${maxAgeDays}-day claim window as of ${snapshot.generated_at}).`;
    } else if (parsedDate.ms > now) {
      timestampLine = `Timestamp check: PASS (occurred_at ${parsedDate.normalized}${dateNote} is within the 5-minute clock-skew grace as of ${snapshot.generated_at}).`;
    } else {
      timestampLine = `Timestamp check: PASS (occurred_at ${parsedDate.normalized}${dateNote} is ${formatAgeDays(ageMs)} old, within the ${maxAgeDays}-day window as of ${snapshot.generated_at}).`;
    }
  }

  // 3. Guest eligibility check (optional)
  let selectedMember: OrderMember | undefined;
  const guestLines: string[] = [];
  if (input.guest === undefined) {
    guestLines.push("Guest check: NOT CHECKED (no guest supplied).");
  } else {
    const resolved = resolveMember(snapshot, input.guest, options, "lip_check_receipt_claim");
    if (!resolved.member) {
      verifications.push("guest could not be uniquely resolved");
      guestLines.push(`Guest check: NEEDS VERIFICATION — ${resolved.message ?? "No guest matches."}`);
    } else {
      selectedMember = resolved.member;
      const memberId = selectedMember.member.member_id;
      const erased = isErased(selectedMember);
      const label = guestLabel(memberId, membersById, profilesById, options.refs);
      if (resolved.caution.length > 0) {
        guestLines.push(...resolved.caution);
      }
      if (erased) {
        rejections.push("member_erased");
        guestLines.push(`Guest check: FAIL (${label} — account is erased and cannot receive credits).`);
      } else if (selectedMember.member.status !== "active") {
        rejections.push(`member_${inert(selectedMember.member.status)}`);
        guestLines.push(`Guest check: FAIL (${label} — account status is ${inert(selectedMember.member.status)}; only active accounts may earn points).`);
      } else {
        guestLines.push(`Guest check: PASS (${label} | status: active | joined_at: ${selectedMember.member.joined_at}).`);
      }

      if (parsedDate && parsedDate.ms < Date.parse(selectedMember.member.joined_at)) {
        verifications.push("receipt occurred before guest joined");
        guestLines.push(`Joined-date note: receipt timestamp (${parsedDate.normalized}) is before the guest's joined_at (${selectedMember.member.joined_at}). Verify whether pre-enrollment receipts qualify.`);
      }

      const cutoffMs = now - maxAgeDays * DAY_MS;
      const recentManuals = snapshot.ledger
        .filter((entry) => entry.operation === "manual" && entry.member_id === memberId && Date.parse(entry.occurred_at) >= cutoffMs)
        .sort((left, right) => Date.parse(right.occurred_at) - Date.parse(left.occurred_at));
      if (recentManuals.length > 0) {
        guestLines.push(`Recent manual credits for guest (last ${maxAgeDays} days: ${recentManuals.length}, verify none covers this receipt):`);
        for (const entry of recentManuals.slice(0, MAX_MANUAL_CREDITS_SHOWN)) {
          const unit = entry.unit ?? defaultUnit;
          const parts = [
            safeId(entry.entry_id),
            ...(entry.adjustment_id ? [`adjustment_id: ${safeId(entry.adjustment_id)}`] : []),
            `amount: ${formatDeltas(unitDeltas([entry], unit))}`,
            `occurred_at: ${entry.occurred_at}`
          ];
          guestLines.push(`  - ${parts.join(" | ")}`);
        }
        if (recentManuals.length > MAX_MANUAL_CREDITS_SHOWN) {
          guestLines.push(`  - and ${recentManuals.length - MAX_MANUAL_CREDITS_SHOWN} more manual credits.`);
        }
      }

      const membership = selectedMember.member.attributes?.membership;
      if (membership && membership.status === "active" && membership.plan_id) {
        const validUntilMs = membership.valid_until ? Date.parse(membership.valid_until) : Number.NaN;
        if (!Number.isFinite(validUntilMs) || validUntilMs <= now) {
          guestLines.push(`Membership note: plan ${safeId(membership.plan_id)} is expired or missing a valid expiry (no multiplier assumed).`);
        } else if (!membershipPolicy) {
          guestLines.push("Membership note: membership policy not available in this snapshot (fail-closed: no multiplier assumed).");
        } else {
          const matchedPlan = membershipPolicy.plans.find((plan) => plan.plan_id === membership.plan_id);
          if (matchedPlan) {
            guestLines.push(`Membership note: active plan ${matchedPlan.name} (${safeId(matchedPlan.plan_id)}); any earn multiplier is excluded from the estimate below.`);
          } else {
            guestLines.push(`Membership note: plan ${safeId(membership.plan_id)} is not present in the active membership policy (fail-closed: no multiplier assumed).`);
          }
        }
      }
    }
  }

  // 4. Location check
  let locationLine: string;
  if (!wantedLocationId) {
    locationLine = "Location check: NOT CHECKED (no location_id supplied).";
  } else if (!snapshot.locations) {
    locationLine = `Location check: NOT CHECKED (location directory is not available in this snapshot; verify ${safeId(wantedLocationId)} in Admin).`;
  } else {
    const matchedLocation = snapshot.locations.find((loc) => loc.location_id === wantedLocationId);
    if (!matchedLocation) {
      rejections.push("unknown_location");
      locationLine = `Location check: FAIL (location ${safeId(wantedLocationId)} was not found in the location directory).`;
    } else if (!matchedLocation.active) {
      rejections.push("inactive_location");
      locationLine = `Location check: FAIL (location ${safeId(wantedLocationId)}${matchedLocation.name ? ` — ${matchedLocation.name}` : ""} is inactive).`;
    } else {
      locationLine = `Location check: PASS (location ${safeId(wantedLocationId)}${matchedLocation.name ? ` — ${matchedLocation.name}` : ""} is active).`;
    }
  }

  // 5. Channel, minimum spend, and estimated accrual
  let channelLine: string;
  let channelPasses: boolean | undefined;
  if (eligibleChannels === undefined) {
    verifications.push("eligible channels missing from snapshot");
    channelLine = "Channel check: NOT CHECKED (eligible channels not available in this snapshot).";
  } else {
    channelPasses = eligibleChannels.includes(input.channel);
    if (!channelPasses) rejections.push("ineligible_channel");
    channelLine = channelPasses
      ? `Channel check: PASS (${input.channel} is eligible; allowed: ${eligibleChannels.join(", ")}).`
      : `Channel check: FAIL (${input.channel} is not in eligible channels: ${eligibleChannels.join(", ")}).`;
  }

  let minSpendLine: string;
  let minSpendPasses: boolean | undefined;
  if (minSpendMinor === undefined) {
    verifications.push("minimum eligible spend missing from snapshot");
    minSpendLine = "Minimum spend check: NOT CHECKED (minimum spend rule not available in this snapshot).";
  } else {
    minSpendPasses = input.eligible_spend_minor_units >= minSpendMinor;
    if (!minSpendPasses) rejections.push("below_minimum_spend");
    const orderDisplay = minSpendCurrency ? formatMoney(input.eligible_spend_minor_units, minSpendCurrency) : `${input.eligible_spend_minor_units} minor units`;
    const minDisplay = minSpendCurrency ? formatMoney(minSpendMinor, minSpendCurrency) : `${minSpendMinor} minor units`;
    minSpendLine = minSpendPasses
      ? `Minimum spend check: PASS (${orderDisplay} meets minimum ${minDisplay}).`
      : `Minimum spend check: FAIL (${orderDisplay} is below minimum eligible spend of ${minDisplay}).`;
  }

  let accrualLine: string;
  if (alreadyPosted) {
    accrualLine = `Estimated accrual: 0 ${defaultUnit} (DO NOT CREDIT — already posted).`;
  } else if (rejections.length > 0) {
    accrualLine = `Estimated accrual: 0 ${defaultUnit} (blocked by failed eligibility checks).`;
  } else if (channelPasses !== true || minSpendPasses !== true) {
    accrualLine = "Estimated accrual: not available in this snapshot (missing channel or minimum spend rules).";
  } else {
    const rules = snapshot.program.account_earning && snapshot.program.account_earning.length > 0
      ? snapshot.program.account_earning
      : earning.rate.amount !== undefined
        ? [{
            unit: defaultUnit,
            mode: (defaultUnit === "visits" || defaultUnit === "stamps" ? "per_order" : "spend") as "spend" | "per_order",
            amount: earning.rate.amount,
            spend: earning.rate.spend
          }]
        : [];
    if (rules.length === 0) {
      verifications.push("earning rate details missing from snapshot");
      accrualLine = "Estimated accrual: not available in this snapshot (missing earning rate details).";
    } else {
      const estimates = rules.map((rule) => {
        const estimated = estimateUnitAmount(rule.unit, input.eligible_spend_minor_units, rule.amount, rule.spend?.amount, rule.mode);
        return estimated === undefined ? `${rule.unit} (rate details missing)` : amountOf(estimated, rule.unit);
      });
      accrualLine = `Estimated accrual (estimate only): ${estimates.join(", ")} (excludes line-item exclusions and tier/membership multipliers).`;
    }
  }

  const hasExclusions = Boolean(
    exclusions && (
      (exclusions.product_ids?.length ?? 0) > 0 ||
      (exclusions.category_ids?.length ?? 0) > 0 ||
      (exclusions.tags?.length ?? 0) > 0 ||
      (exclusions.line_kinds?.length ?? 0) > 0
    )
  );

  // 6. Verdict precedence: DUPLICATE > REJECTED > NEEDS VERIFICATION > ELIGIBLE FOR MANUAL REVIEW
  const verdict = alreadyPosted
    ? "DUPLICATE — ALREADY POSTED (DO NOT CREDIT — already posted)"
    : rejections.length > 0
      ? `REJECTED (${rejections.join(", ")})`
      : verifications.length > 0
        ? `NEEDS VERIFICATION (${verifications.join("; ")})`
        : "ELIGIBLE FOR MANUAL REVIEW";

  const spendDisplay = currency
    ? formatMoney(input.eligible_spend_minor_units, currency)
    : `${input.eligible_spend_minor_units} minor units (currency not available in this snapshot)`;

  return [
    GUEST_TEXT_NOTICE,
    `Receipt claim check for order ${displayOrderId} (${snapshot.program.name}, snapshot as of ${snapshot.generated_at}):`,
    `Verdict: ${verdict}`,
    `Claimed spend: ${spendDisplay} (after discounts, before tax, tip, and excluded items) | Channel: ${input.channel} | Max age: ${maxAgeDays} days`,
    "",
    ...duplicateLines,
    timestampLine,
    ...guestLines,
    locationLine,
    channelLine,
    minSpendLine,
    accrualLine,
    ...(hasExclusions ? ["Note: Program defines line-item exclusions, which cannot be checked without receipt line items."] : []),
    "",
    READ_ONLY_REMINDER
  ].join("\n");
}

interface ReversalOrderAnomaly {
  kind: "reversal_or_adjustment";
  orderId: string;
  latestMs: number;
  latestAt: string;
  memberIds: string[];
  netDeltas: Map<string, bigint>;
  reversalEntries: number;
  adjustmentEntries: number;
  accrualEntries: number;
  redemptionEntries: number;
  reversedReservations: number;
}

interface UncapturedReservationAnomaly {
  kind: "uncaptured_reservation";
  orderId: string;
  reservationId: string;
  latestMs: number;
  latestAt: string;
  memberId: string;
  rewardLabel: string;
  costLabel: string;
  state: "active" | "expired";
  expiresAt: string;
}

type OrderAnomaly = ReversalOrderAnomaly | UncapturedReservationAnomaly;

/** Read-only triage report of recent order anomalies relevant to receipt disputes. */
export function summarizeUnlinkedOrders(
  snapshot: OrderSnapshot,
  input: SummarizeUnlinkedOrdersInput,
  options: OrderToolOptions
): string {
  const days = input.days ?? DEFAULT_LOOKBACK_DAYS;
  const now = Date.parse(snapshot.generated_at);
  const cutoff = now - days * DAY_MS;
  const defaultUnit = snapshot.program.earning.rate.unit;
  const safeId = makeSafeId(snapshot);
  const rewardNames = new Map(snapshot.program.rewards.map(({ reward_id, name }) => [reward_id, name]));

  let filterMemberId: string | undefined;
  let guestHeader = "Guest filter: all guests";
  if (input.guest !== undefined) {
    const resolved = resolveMember(snapshot, input.guest, options, "lip_summarize_unlinked_orders", true);
    if (!resolved.member) {
      return [
        GUEST_TEXT_NOTICE,
        `Unlinked order triage (last ${days} days as of ${snapshot.generated_at}, read-only):`,
        resolved.message ?? "No guest matches that reference or first name."
      ].join("\n");
    }
    filterMemberId = resolved.member.member.member_id;
    guestHeader = `Guest filter: ${options.refs.refFor(filterMemberId)}`;
  }

  const index = buildActivityIndex(snapshot);
  const capturedOrAccruedOrders = new Set<string>();
  const capturedOrAccruedReservations = new Set<string>();
  const anomalies: OrderAnomaly[] = [];

  // 1. Orders with reversals or adjustments, using full parent/child/reservation chains.
  for (const orderId of index.orderIds) {
    const { entries, reservations } = collectOrderActivity(index, orderId);
    for (const entry of entries) {
      if (entry.operation === "accrual" || entry.operation === "redemption") {
        capturedOrAccruedOrders.add(orderId);
        if (entry.reservation_id) capturedOrAccruedReservations.add(entry.reservation_id);
      }
    }

    const reversalEntries = entries.filter((entry) => entry.operation === "reversal").length;
    const adjustmentEntries = entries.filter((entry) => entry.operation === "adjustment").length;
    const reversedReservations = reservations.filter((reservation) => reservation.status === "reversed").length;
    if (reversalEntries === 0 && adjustmentEntries === 0 && reversedReservations === 0) continue;

    const memberIds = [...new Set([
      ...entries.map((entry) => entry.member_id),
      ...reservations.map((reservation) => reservation.member_id)
    ])];
    if (filterMemberId && !memberIds.includes(filterMemberId)) continue;

    let latestMs = Number.NEGATIVE_INFINITY;
    for (const entry of entries) {
      const ts = Date.parse(entry.occurred_at);
      if (Number.isFinite(ts) && ts > latestMs) latestMs = ts;
    }
    for (const reservation of reservations) {
      const ts = Date.parse(reservation.reversed_at ?? reservation.captured_at ?? reservation.created_at);
      if (Number.isFinite(ts) && ts > latestMs) latestMs = ts;
    }
    if (!Number.isFinite(latestMs) || latestMs < cutoff) continue;

    anomalies.push({
      kind: "reversal_or_adjustment",
      orderId,
      latestMs,
      latestAt: new Date(latestMs).toISOString(),
      memberIds,
      netDeltas: unitDeltas(entries, defaultUnit),
      reversalEntries,
      adjustmentEntries,
      accrualEntries: entries.filter((entry) => entry.operation === "accrual").length,
      redemptionEntries: entries.filter((entry) => entry.operation === "redemption").length,
      reversedReservations
    });
  }

  // 2. Active/expired reservations without a matching capture or accrual
  for (const reservation of snapshot.reservations) {
    if (reservation.status !== "reserved" && reservation.status !== "expired") continue;
    if (reservation.captured_at) continue;
    if (capturedOrAccruedReservations.has(reservation.reservation_id) || capturedOrAccruedOrders.has(reservation.order_id)) {
      continue;
    }
    if (filterMemberId && reservation.member_id !== filterMemberId) continue;
    const createdMs = Date.parse(reservation.created_at);
    if (!Number.isFinite(createdMs) || createdMs < cutoff) continue;

    const state: "active" | "expired" =
      reservation.status === "reserved" && Date.parse(reservation.expires_at) > now ? "active" : "expired";
    anomalies.push({
      kind: "uncaptured_reservation",
      orderId: reservation.order_id,
      reservationId: reservation.reservation_id,
      latestMs: createdMs,
      latestAt: new Date(createdMs).toISOString(),
      memberId: reservation.member_id,
      rewardLabel: rewardNames.get(reservation.reward_id) ?? safeId(reservation.reward_id),
      costLabel: amountOf(reservation.cost.amount, reservation.cost.unit),
      state,
      expiresAt: reservation.expires_at
    });
  }

  // Cap at MAX_ANOMALY_ORDERS distinct orders, sorted newest-first.
  const newestByOrder = new Map<string, number>();
  for (const item of anomalies) {
    const prev = newestByOrder.get(item.orderId);
    if (prev === undefined || item.latestMs > prev) newestByOrder.set(item.orderId, item.latestMs);
  }
  const rankedOrderIds = [...newestByOrder.entries()]
    .sort((left, right) => right[1] !== left[1] ? right[1] - left[1] : left[0].localeCompare(right[0]));
  const totalOrders = rankedOrderIds.length;
  const keptOrderIds = new Set(rankedOrderIds.slice(0, MAX_ANOMALY_ORDERS).map(([orderId]) => orderId));

  const keptReversals = anomalies
    .filter((item): item is ReversalOrderAnomaly => item.kind === "reversal_or_adjustment" && keptOrderIds.has(item.orderId))
    .sort((left, right) => right.latestMs !== left.latestMs ? right.latestMs - left.latestMs : left.orderId.localeCompare(right.orderId));
  const keptReservations = anomalies
    .filter((item): item is UncapturedReservationAnomaly => item.kind === "uncaptured_reservation" && keptOrderIds.has(item.orderId))
    .sort((left, right) => right.latestMs !== left.latestMs ? right.latestMs - left.latestMs : left.orderId.localeCompare(right.orderId));

  const lines: string[] = [
    GUEST_TEXT_NOTICE,
    `Unlinked order triage (last ${days} days as of ${snapshot.generated_at}, read-only):`,
    `${guestHeader} | Showing ${keptOrderIds.size} of ${totalOrders} matching ${totalOrders === 1 ? "order" : "orders"} (max ${MAX_ANOMALY_ORDERS}, newest first).`
  ];

  if (totalOrders === 0) {
    lines.push("No orders with reversals/adjustments or uncaptured reservations found in this window.");
    return lines.join("\n");
  }

  lines.push("", `Orders with reversals or adjustments (${keptReversals.length}):`);
  if (keptReversals.length === 0) {
    lines.push("- None in the displayed set.");
  } else {
    for (const item of keptReversals) {
      const refsList = item.memberIds.map((id) => options.refs.refFor(id)).join(", ");
      const flags = [
        ...(item.reversalEntries > 0 ? [`${count(item.reversalEntries, "reversal", "reversals")}`] : []),
        ...(item.reversedReservations > 0 ? [`${count(item.reversedReservations, "reversed reservation", "reversed reservations")}`] : []),
        ...(item.adjustmentEntries > 0 ? [`${count(item.adjustmentEntries, "adjustment", "adjustments")}`] : []),
        ...(item.accrualEntries > 0 ? [`${count(item.accrualEntries, "accrual", "accruals")}`] : []),
        ...(item.redemptionEntries > 0 ? [`${count(item.redemptionEntries, "redemption", "redemptions")}`] : [])
      ].join(", ");
      lines.push(
        `- ${safeId(item.orderId)} | latest: ${item.latestAt} | net delta: ${formatDeltas(item.netDeltas)} | ${flags} | guest: ${refsList}`
      );
    }
  }

  lines.push("", `Active or expired reservations without matching capture/accrual (${keptReservations.length}):`);
  if (keptReservations.length === 0) {
    lines.push("- None in the displayed set.");
  } else {
    for (const item of keptReservations) {
      lines.push(
        `- ${safeId(item.orderId)} | reservation: ${safeId(item.reservationId)} | status: ${item.state} | reward: ${item.rewardLabel} | cost: ${item.costLabel} | created: ${item.latestAt} | expires: ${item.expiresAt} | guest: ${options.refs.refFor(item.memberId)}`
      );
    }
  }

  lines.push("", "Read-only triage: no points, orders, or reservations were modified. Verify disputed receipts in Admin.");
  return lines.join("\n");
}

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });

/** Read-only missed-purchase / receipt claim validation and anomaly triage tools. */
export function registerReceiptTools(
  server: McpServer,
  options: OrderToolOptions,
  orders: () => Promise<OrderSnapshot>
): void {
  server.registerTool(
    "lip_check_receipt_claim",
    {
      description:
        "Validate a candidate missed-purchase receipt claim without mutating or crediting points. Checks duplicate order_id posting (exact, near-identical, reversals/adjustments, and manual credits referencing order_id), ISO-8601 timestamp window and clock skew, optional guest status/joined_at/recent manual credits/membership policy, optional location status when available, channel, minimum spend, and estimated accrual. Read-only; apply manual adjustments via POST /lip/v1/ledger/manual-adjustments with order_id in reason.",
      inputSchema: z.object({
        order_id: z.string().min(1).max(200).describe("Receipt or order ID to check for duplicate posting"),
        eligible_spend_minor_units: z.number().int().min(0).refine(Number.isSafeInteger, "Must be a safe integer")
          .describe("Eligible spend in minor units after discounts and before tax, tip, service charges, and excluded items"),
        channel: z.enum(ORDER_CHANNELS).describe("Order channel, for example counter, web, mobile, pickup, delivery, or third_party"),
        occurred_at: z.string().min(1).max(64).describe("ISO-8601 date or date-time string when the receipt purchase occurred"),
        location_id: z.string().min(1).max(128).optional().describe("Optional location ID from the receipt"),
        guest: z.string().max(200).optional().describe("Optional guest session reference or first name"),
        max_age_days: z.number().int().min(1).max(365).optional().describe("Maximum allowed receipt age in days relative to snapshot time (default 30)")
      }),
      annotations: { readOnlyHint: true }
    },
    async (input) => text(checkReceiptClaim(await orders(), input, options))
  );

  server.registerTool(
    "lip_summarize_unlinked_orders",
    {
      description:
        "Read-only triage report of recent order anomalies relevant to receipt disputes: orders with reversals/adjustments and their net delta, plus active/expired reservations without a matching capture or accrual. Capped at 25 orders, sorted newest-first, using session guest-... references only (never raw guest IDs, names, emails, phones, or birth dates).",
      inputSchema: z.object({
        days: z.number().int().min(1).max(365).optional().describe("Lookback window in days relative to snapshot time (default 30)"),
        guest: z.string().max(200).optional().describe("Optional guest session reference or first name filter")
      }),
      annotations: { readOnlyHint: true }
    },
    async (input) => text(summarizeUnlinkedOrders(await orders(), input, options))
  );
}
