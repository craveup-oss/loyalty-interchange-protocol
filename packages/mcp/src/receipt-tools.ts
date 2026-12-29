import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { amountOf } from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, inert } from "./guest-text.js";
import {
  ORDER_CHANNELS,
  estimateUnitAmount,
  formatDeltas,
  formatMoney,
  guestLabel,
  isErased,
  knownMemberIdsOf,
  matchOrderActivity,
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
const DEFAULT_MAX_AGE_DAYS = 30;
const DEFAULT_LOOKBACK_DAYS = 30;
const MAX_ANOMALY_ORDERS = 25;

const ISO_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/i;

const READ_ONLY_REMINDER =
  "Read-only check: no points were credited and nothing was modified. " +
  "Staff must verify the physical or POS receipt and apply any manual adjustment in Admin.";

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
      const tzh = Number(tz!.slice(1, 3));
      const tzm = Number(tz!.slice(4, 6));
      if (tzh > 23 || tzm > 59) return undefined;
    }
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return undefined;
    return { ms, dateOnly: false, normalized: new Date(ms).toISOString() };
  }
  return undefined;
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

  // 1. Duplicate check (exact order_id + linked related_entry_id / reservation_id chains)
  const membersById = new Map(snapshot.members.map((entry) => [entry.member.member_id, entry]));
  const profilesById = new Map(snapshot.customer_data.profiles.map((profile) => [profile.member_id, profile]));
  const matched = wantedOrderId ? matchOrderActivity(snapshot, wantedOrderId) : { entries: [], reservations: [] };
  const duplicateLines: string[] = [];

  if (!wantedOrderId) {
    duplicateLines.push("Duplicate check: SKIPPED (empty order_id).");
  } else if (matched.entries.length === 0 && matched.reservations.length === 0) {
    duplicateLines.push(`Duplicate check: PASS (no existing ledger entries or reservations match order ${displayOrderId}).`);
  } else {
    const accrualEntries = matched.entries.filter((entry) => entry.operation === "accrual");
    const reversalEntries = matched.entries.filter((entry) => entry.operation === "reversal");
    const adjustmentEntries = matched.entries.filter((entry) => entry.operation === "adjustment");
    const redemptionEntries = matched.entries.filter((entry) => entry.operation === "redemption");
    const reversedReservations = matched.reservations.filter((reservation) => reservation.status === "reversed");
    const allDeltas = unitDeltas(matched.entries, defaultUnit);
    const earnedDeltas = unitDeltas([...accrualEntries, ...adjustmentEntries, ...reversalEntries], defaultUnit);
    const locationsSeen = [...new Set(matched.entries.map((entry) => entry.location_id).filter((id): id is string => Boolean(id)))];
    const safeLocations = locationsSeen.map((id) => safeId(id));

    const summaryParts = [
      count(matched.entries.length, "ledger entry", "ledger entries"),
      count(matched.reservations.length, "reservation", "reservations"),
      `net delta ${formatDeltas(allDeltas)}`
    ];
    if (reversalEntries.length > 0 || reversedReservations.length > 0) {
      summaryParts.push(`reversals: ${count(reversalEntries.length, "entry", "entries")}, ${count(reversedReservations.length, "reversed reservation", "reversed reservations")}`);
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

    if (accrualEntries.length > 0 && hasPositiveDelta(earnedDeltas)) {
      alreadyPosted = true;
      duplicateLines.push(
        `Duplicate check: FAIL — DO NOT CREDIT — already posted (${summaryParts.join("; ")}).`
      );
    } else if (accrualEntries.length > 0) {
      verifications.push("existing accrual was reversed or adjusted to zero/negative");
      duplicateLines.push(
        `Duplicate check: NEEDS VERIFICATION (order ${displayOrderId} already has an accrual that was reversed/adjusted; verify reason in Admin before issuing any credit — ${summaryParts.join("; ")}).`
      );
    } else {
      verifications.push("existing redemption or reservation on order_id without accrual");
      duplicateLines.push(
        `Duplicate check: NEEDS VERIFICATION (no accrual entry found, but order ${displayOrderId} already has activity — ${summaryParts.join("; ")}).`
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
  }

  // 2. Timestamp window check
  const parsedDate = parseStrictIsoDate(input.occurred_at);
  let timestampLine: string;
  if (!parsedDate) {
    rejections.push("invalid_occurred_at");
    timestampLine = `Timestamp check: FAIL (invalid ISO-8601 date/time: "${inert(input.occurred_at)}").`;
  } else {
    const ageMs = now - parsedDate.ms;
    const dateNote = parsedDate.dateOnly ? " (date-only input interpreted as 00:00:00Z)" : "";
    if (parsedDate.ms > now + CLOCK_SKEW_MS) {
      rejections.push("future_timestamp");
      timestampLine = `Timestamp check: FAIL (occurred_at ${parsedDate.normalized}${dateNote} is in the future relative to ${snapshot.generated_at}, beyond the 5-minute clock-skew grace).`;
    } else if (ageMs > maxAgeDays * DAY_MS) {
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
    const resolved = resolveMember(snapshot, input.guest, options, "lip_summarize_unlinked_orders");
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

  const entryById = new Map(snapshot.ledger.map((entry) => [entry.entry_id, entry]));
  const reservationById = new Map(snapshot.reservations.map((reservation) => [reservation.reservation_id, reservation]));

  // Map entries without order_id back to their chain's order_id when linked via related_entry_id or reservation_id.
  const resolveOrderId = (entry: OrderSnapshot["ledger"][number]): string | undefined => {
    const visited = new Set<string>();
    let current: OrderSnapshot["ledger"][number] | undefined = entry;
    while (current && !visited.has(current.entry_id)) {
      if (current.order_id) return current.order_id;
      if (current.reservation_id) {
        const res = reservationById.get(current.reservation_id);
        if (res?.order_id) return res.order_id;
      }
      visited.add(current.entry_id);
      current = current.related_entry_id ? entryById.get(current.related_entry_id) : undefined;
    }
    return undefined;
  };

  const entriesByOrder = new Map<string, OrderSnapshot["ledger"]>();
  const capturedOrAccruedOrders = new Set<string>();
  const capturedOrAccruedReservations = new Set<string>();
  for (const entry of snapshot.ledger) {
    const orderId = resolveOrderId(entry);
    if (orderId) {
      const list = entriesByOrder.get(orderId);
      if (list) list.push(entry);
      else entriesByOrder.set(orderId, [entry]);
    }
    if (entry.operation === "accrual" || entry.operation === "redemption") {
      if (orderId) capturedOrAccruedOrders.add(orderId);
      if (entry.reservation_id) capturedOrAccruedReservations.add(entry.reservation_id);
    }
  }

  const reservationsByOrder = new Map<string, OrderSnapshot["reservations"]>();
  for (const reservation of snapshot.reservations) {
    const list = reservationsByOrder.get(reservation.order_id);
    if (list) list.push(reservation);
    else reservationsByOrder.set(reservation.order_id, [reservation]);
  }

  const anomalies: OrderAnomaly[] = [];

  // 1. Orders with reversals or adjustments
  const allOrderIds = new Set([...entriesByOrder.keys(), ...reservationsByOrder.keys()]);
  for (const orderId of allOrderIds) {
    const entries = entriesByOrder.get(orderId) ?? [];
    const reservations = reservationsByOrder.get(orderId) ?? [];
    const reversalEntries = entries.filter((entry) => entry.operation === "reversal").length;
    const adjustmentEntries = entries.filter((entry) => entry.operation === "adjustment").length;
    const reversedReservations = reservations.filter((reservation) => reservation.status === "reversed").length;
    if (reversalEntries === 0 && adjustmentEntries === 0 && reversedReservations === 0) continue;

    const memberIds = [...new Set([
      ...entries.map((entry) => entry.member_id),
      ...reservations.map((reservation) => reservation.member_id)
    ])];
    if (filterMemberId && !memberIds.includes(filterMemberId)) continue;

    const timestamps = [
      ...entries.map((entry) => Date.parse(entry.occurred_at)),
      ...reservations.map((reservation) => Date.parse(reservation.reversed_at ?? reservation.captured_at ?? reservation.created_at))
    ].filter(Number.isFinite);
    const latestMs = timestamps.length > 0 ? Math.max(...timestamps) : Number.NaN;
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
        "Validate a candidate missed-purchase receipt claim without mutating or crediting points. Checks duplicate order_id posting (including reversals/adjustments), ISO-8601 timestamp window and clock skew, optional guest status/joined_at/membership policy, optional location status when available, channel, minimum spend, and estimated accrual. Read-only; staff must verify the physical/POS receipt and apply any manual adjustment in Admin.",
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
