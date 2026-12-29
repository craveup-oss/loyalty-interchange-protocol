import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  identitySignals,
  isErasedMember,
  type GuestFacts,
  type GuestSnapshot,
  type GuestSummary
} from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, firstNameOf, inert, type GuestRefs } from "./guest-text.js";
import { labelOf, resolveGuest } from "./guest-tools.js";

const WHERE_RESULTS_GO = "Results go to the AI app you use and to whoever runs it.";
const MERGE_READ_ONLY_FOOTER =
  "Read-only rehearsal: no accounts were merged, transferred, closed, or modified. " +
  "Email addresses, phone numbers, internal member IDs, issued reward IDs, reservation IDs, order IDs, and coupon/QR codes are omitted here. " +
  "Execution stays in Admin.";
const LIFECYCLE_READ_ONLY_FOOTER =
  "Read-only rehearsal: nothing was changed, suspended, reactivated, closed, or erased. " +
  "A human performs lifecycle actions in Admin. " +
  "Email addresses, phone numbers, internal member IDs, issued reward IDs, reservation IDs, and coupon/QR codes are omitted here.";

export type LifecycleAction = "suspend" | "reactivate" | "close" | "erase";
type MarketingAnswer = "yes" | "no" | "not asked" | "by email only";
type EffectiveRewardStatus = "active" | "reserved" | "redeemed" | "expired" | "cancelled" | "other";

export interface LifecycleToolOptions {
  shareContactDetails: boolean;
  refs: GuestRefs;
}

interface RewardCounts {
  active: number;
  reserved: number;
  redeemed: number;
  expired: number;
  cancelled: number;
  other: number;
}

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });
const dateOf = (value: string | Date) => {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(parsed)) return "unknown date";
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(parsed));
};
const formatUnit = (amount: bigint | number, unit: string) =>
  inert(amount === 1 || amount === 1n ? unit.replace(/s$/, "") : unit);
const safeAmountOf = (amount: number, unit: string) =>
  `${new Intl.NumberFormat("en-US").format(amount)} ${formatUnit(amount, unit)}`;
const formatBigIntAmount = (amount: bigint, unit: string) =>
  `${new Intl.NumberFormat("en-US").format(amount)} ${formatUnit(amount, unit)}`;

function balancesByUnit(
  snapshot: GuestSnapshot,
  memberId: string,
  fallback: { unit: string; available: number }
): Map<string, { values: number[]; sum: bigint | null }> {
  const entry = snapshot.members.find(({ member }) => member.member_id === memberId);
  const rawList = entry?.balances && entry.balances.length > 0 ? entry.balances : [fallback];
  const map = new Map<string, { values: number[]; sum: bigint | null }>();
  for (const item of rawList) {
    const existing = map.get(item.unit) ?? { values: [], sum: 0n };
    existing.values.push(item.available);
    existing.sum = existing.sum !== null && Number.isSafeInteger(item.available)
      ? existing.sum + BigInt(item.available)
      : null;
    map.set(item.unit, existing);
  }
  return map;
}

function summarizeUnitBalance(
  unit: string,
  entry: { values: number[]; sum: bigint | null } | undefined
): string {
  if (!entry) return safeAmountOf(0, unit);
  if (entry.sum === null) return `unavailable (${inert(unit)}: non-integer or unsafe value)`;
  return formatBigIntAmount(entry.sum, unit);
}

function heldBack(guest: GuestFacts): boolean {
  return guest.status === "closed" || guest.marketingConsent !== true || guest.refused !== undefined;
}

function marketingAnswer(guest: GuestFacts, erased: boolean): MarketingAnswer {
  if (erased || guest.status === "closed" || guest.marketingConsent === false || guest.refused === "all") return "no";
  if (guest.marketingConsent === undefined) return "not asked";
  return guest.refused === "phone" ? "by email only" : "yes";
}

function marketingDisplay(guest: GuestFacts, erased: boolean): string {
  const answer = marketingAnswer(guest, erased);
  if (answer === "not asked" && guest.refused === "phone") {
    return "not asked (phone restricted by linked opt-out; if opted in later, email only)";
  }
  return answer;
}

function marketingUnion(
  source: MarketingAnswer,
  target: MarketingAnswer,
  phoneRestricted: boolean
): { answer: MarketingAnswer; note: string } {
  if (source === "no" || target === "no") {
    return {
      answer: "no",
      note: "Strict opt-out wins: at least one account refused marketing or is closed. Never upgrade no to yes."
    };
  }
  if (source === "not asked" || target === "not asked") {
    if (phoneRestricted || source === "by email only" || target === "by email only") {
      return {
        answer: "not asked",
        note: "Phone marketing is restricted by a linked opt-out. Do not send marketing until asked; if opted in later, email only."
      };
    }
    return {
      answer: "not asked",
      note: "Never upgrade not asked to yes without explicit guest consent."
    };
  }
  if (source === "by email only" && target === "by email only") {
    return {
      answer: "by email only",
      note: "Both accounts carry a linked phone opt-out; email only."
    };
  }
  if (phoneRestricted || source === "by email only" || target === "by email only") {
    return {
      answer: "by email only",
      note: "Stricter restriction wins: a linked phone opt-out applies across the merged account."
    };
  }
  return { answer: "yes", note: "Both accounts agreed to marketing with no linked opt-out." };
}

function reservedIssuedRewardIds(snapshot: GuestSnapshot): Set<string> {
  return new Set(
    (snapshot.reservations ?? [])
      .filter((reservation) => reservation.status === "reserved" && reservation.issued_reward_id)
      .map((reservation) => reservation.issued_reward_id!)
  );
}

function effectiveRewardStatus(
  reward: GuestSnapshot["issued_rewards"][number],
  reservedIds: Set<string>,
  nowMs: number
): EffectiveRewardStatus {
  if (reward.status === "issued") {
    // Check active reservations before expiry to match engine.expireIssuedReward and gift-tools.ts.
    if (reward.issued_reward_id && reservedIds.has(reward.issued_reward_id)) return "reserved";
    if (reward.expires_at && !(Date.parse(reward.expires_at) > nowMs)) return "expired";
    return "active";
  }
  if (reward.status === "redeemed" || reward.status === "expired" || reward.status === "cancelled") {
    return reward.status;
  }
  return "other";
}

function countIssuedRewards(
  snapshot: GuestSnapshot,
  memberId: string,
  reservedIds: Set<string>,
  nowMs: number
): RewardCounts {
  const counts: RewardCounts = { active: 0, reserved: 0, redeemed: 0, expired: 0, cancelled: 0, other: 0 };
  for (const reward of snapshot.issued_rewards) {
    if (reward.member_id !== memberId) continue;
    counts[effectiveRewardStatus(reward, reservedIds, nowMs)] += 1;
  }
  return counts;
}

function addRewardCounts(a: RewardCounts, b: RewardCounts): RewardCounts {
  return {
    active: a.active + b.active,
    reserved: a.reserved + b.reserved,
    redeemed: a.redeemed + b.redeemed,
    expired: a.expired + b.expired,
    cancelled: a.cancelled + b.cancelled,
    other: a.other + b.other
  };
}

function formatRewardCounts(counts: RewardCounts): string {
  const parts = [
    `${counts.active} active`,
    `${counts.reserved} reserved`,
    `${counts.redeemed} redeemed`,
    `${counts.expired} expired`,
    `${counts.cancelled} cancelled`
  ];
  if (counts.other > 0) parts.push(`${counts.other} other`);
  return parts.join(", ");
}

function activeReservationsCount(snapshot: GuestSnapshot, memberId: string, nowMs: number): number {
  const memberIssuedIds = new Set(
    snapshot.issued_rewards
      .filter((reward) => reward.member_id === memberId && reward.issued_reward_id)
      .map((reward) => reward.issued_reward_id!)
  );
  let count = 0;
  for (const reservation of snapshot.reservations ?? []) {
    if (reservation.status !== "reserved") continue;
    const ownsByMember = reservation.member_id === memberId;
    const ownsByIssuedReward = reservation.issued_reward_id !== undefined && memberIssuedIds.has(reservation.issued_reward_id);
    if (!ownsByMember && !ownsByIssuedReward) continue;
    // Fail safe when expires_at is absent or unreadable so a blocker is never silently cleared.
    if (reservation.expires_at !== undefined) {
      const expiresMs = Date.parse(reservation.expires_at);
      if (Number.isFinite(expiresMs) && expiresMs <= nowMs) continue;
    }
    count += 1;
  }
  return count;
}

function overlappingAccrualOrderCount(snapshot: GuestSnapshot, sourceId: string, targetId: string): number {
  const sourceOrders = new Set<string>();
  const shared = new Set<string>();
  for (const entry of snapshot.ledger) {
    if (entry.operation !== "accrual" || !entry.order_id) continue;
    if (entry.member_id === sourceId) sourceOrders.add(entry.order_id);
  }
  for (const entry of snapshot.ledger) {
    if (entry.operation !== "accrual" || !entry.order_id) continue;
    if (entry.member_id === targetId && sourceOrders.has(entry.order_id)) shared.add(entry.order_id);
  }
  return shared.size;
}

function statusDisplay(guest: GuestFacts, erased: boolean): string {
  return erased ? `${inert(guest.status)} (erased — lip-erasure marker on record)` : inert(guest.status);
}

function guestLabel(guest: GuestFacts, erased: boolean, options: LifecycleToolOptions): string {
  if (erased) return `No name on record (reference ${options.refs.refFor(guest.memberId)})`;
  return labelOf(guest, options);
}

function relayIndicator(
  guest: GuestFacts,
  erased: boolean,
  relayIds: Set<string>,
  shareContactDetails: boolean
): string {
  if (erased) return "false";
  if (shareContactDetails && heldBack(guest)) return "not shown";
  return String(relayIds.has(guest.memberId));
}

function laterIso(left: string | undefined, right: string | undefined): string | undefined {
  if (!left) return right;
  if (!right) return left;
  return Date.parse(left) >= Date.parse(right) ? left : right;
}

function earlierIso(left: string, right: string): string {
  return Date.parse(left) <= Date.parse(right) ? left : right;
}

function sharedContactSummary(
  source: GuestFacts,
  target: GuestFacts,
  sourceErased: boolean,
  targetErased: boolean,
  signals: ReturnType<typeof identitySignals>,
  shareContactDetails: boolean
): string {
  if (sourceErased || targetErased) {
    return "unavailable (at least one account is erased)";
  }
  if (shareContactDetails && (heldBack(source) || heldBack(target))) {
    return "not shown (contact sharing is on and at least one guest has not agreed to marketing; review in Admin or turn contact sharing off)";
  }
  const matches: string[] = [];
  if (signals.shared_email_groups.some((group) => group.includes(source.memberId) && group.includes(target.memberId))) {
    matches.push("shared_email");
  }
  if (signals.shared_phone_groups.some((group) => group.includes(source.memberId) && group.includes(target.memberId))) {
    matches.push("shared_phone");
  }
  const sourceFirst = firstNameOf(source.name)?.toLowerCase();
  const targetFirst = firstNameOf(target.name)?.toLowerCase();
  if (sourceFirst && targetFirst && sourceFirst === targetFirst) {
    matches.push("same_first_name (weak signal only)");
  }
  return matches.length > 0 ? matches.join(", ") : "none detected";
}

function refusalFor(which: "source_guest" | "target_guest", body: string): string {
  return `${which}: ${body}`;
}

export function planMemberMerge(
  snapshot: GuestSnapshot,
  summary: GuestSummary,
  sourceQuery: string,
  targetQuery: string,
  options: LifecycleToolOptions
): string {
  const sourceResolved = resolveGuest(summary, sourceQuery, options, "lip_plan_member_merge");
  if (sourceResolved.kind === "text") {
    return `${GUEST_TEXT_NOTICE}\nMerge plan refused — could not uniquely resolve source_guest.\n\n${refusalFor("source_guest", sourceResolved.body)}\n\n${MERGE_READ_ONLY_FOOTER}`;
  }
  const targetResolved = resolveGuest(summary, targetQuery, options, "lip_plan_member_merge");
  if (targetResolved.kind === "text") {
    return `${GUEST_TEXT_NOTICE}\nMerge plan refused — could not uniquely resolve target_guest.\n\n${refusalFor("target_guest", targetResolved.body)}\n\n${MERGE_READ_ONLY_FOOTER}`;
  }

  const source = sourceResolved.guest;
  const target = targetResolved.guest;
  const nowMs = summary.at.getTime();
  const erasedIds = new Set(snapshot.members.filter(isErasedMember).map(({ member }) => member.member_id));
  const sourceErased = erasedIds.has(source.memberId);
  const targetErased = erasedIds.has(target.memberId);
  const signals = snapshot.identity_signals ?? identitySignals(snapshot);
  const relayIds = new Set(signals.apple_private_relay.filter((id) => !erasedIds.has(id)));
  const sourceRelay = relayIndicator(source, sourceErased, relayIds, options.shareContactDetails);
  const targetRelay = relayIndicator(target, targetErased, relayIds, options.shareContactDetails);

  const cautions = [
    ...sourceResolved.caution.map((line) => `source_guest: ${line}`),
    ...targetResolved.caution.map((line) => `target_guest: ${line}`)
  ];

  if (source.memberId === target.memberId) {
    return [
      `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, read-only member merge rehearsal.\n`,
      ...cautions,
      `Source (merge from): ${guestLabel(source, sourceErased, options)} | status: ${statusDisplay(source, sourceErased)} | joined: ${dateOf(source.joinedAt)} | apple_private_relay: ${sourceRelay}`,
      `Target (keep): ${guestLabel(target, targetErased, options)} | status: ${statusDisplay(target, targetErased)} | joined: ${dateOf(target.joinedAt)} | apple_private_relay: ${targetRelay}`,
      "",
      "Merge eligibility: BLOCKED (1 blocker found)",
      "Blockers:",
      "- Same guest: source_guest and target_guest resolve to the same account. Nothing to merge.",
      "",
      MERGE_READ_ONLY_FOOTER
    ].join("\n");
  }

  const reservedIds = reservedIssuedRewardIds(snapshot);
  const sourceReservations = activeReservationsCount(snapshot, source.memberId, nowMs);
  const targetReservations = activeReservationsCount(snapshot, target.memberId, nowMs);
  const sourceRewards = countIssuedRewards(snapshot, source.memberId, reservedIds, nowMs);
  const targetRewards = countIssuedRewards(snapshot, target.memberId, reservedIds, nowMs);
  const combinedRewards = addRewardCounts(sourceRewards, targetRewards);
  const overlappingOrders = overlappingAccrualOrderCount(snapshot, source.memberId, target.memberId);

  const sourceBalances = balancesByUnit(snapshot, source.memberId, source.balance);
  const targetBalances = balancesByUnit(snapshot, target.memberId, target.balance);
  const sourceHasNonZeroBalance = [...sourceBalances.values()].some(({ sum }) => sum === null || sum !== 0n);

  const blockers: string[] = [];
  if (sourceErased || targetErased) {
    const which = sourceErased && targetErased ? "Both accounts are" : sourceErased ? "Source account is" : "Target account is";
    blockers.push(`Erased account (hard block): ${which} erased (lip-erasure marker on record). Erased guests retain ledger history only and must never be merged.`);
  }
  if (!sourceErased && source.status !== "active") {
    blockers.push(
      sourceHasNonZeroBalance
        ? `Source status: source account is "${inert(source.status)}" (not active) with non-zero balance. Debiting a non-active source via postManualAdjustment fails with member_not_active, and there is no reactivate endpoint.`
        : `Source status: source account is "${inert(source.status)}" (not active). Manual balance adjustments on a non-active source fail with member_not_active, and there is no reactivate endpoint.`
    );
  }
  if (!targetErased && target.status !== "active") {
    blockers.push(`Target status: target account is "${inert(target.status)}" (not active). Consolidate into an active target account.`);
  }
  if (source.balance.unit !== target.balance.unit) {
    blockers.push(`Balance unit mismatch: source uses "${inert(source.balance.unit)}" while target uses "${inert(target.balance.unit)}". Cannot sum balances across different units.`);
  }

  let combinedBalanceLine: string;
  if (source.balance.unit !== target.balance.unit) {
    combinedBalanceLine = `unavailable (unit mismatch: ${inert(source.balance.unit)} vs ${inert(target.balance.unit)})`;
  } else if (
    !Number.isSafeInteger(source.balance.available) ||
    !Number.isSafeInteger(target.balance.available)
  ) {
    blockers.push(`Balance overflow/invalid integer (${inert(source.balance.unit)}): at least one balance is not a safe integer.`);
    combinedBalanceLine = "unavailable (non-integer or unsafe balance value)";
  } else {
    const sum = BigInt(source.balance.available) + BigInt(target.balance.available);
    if (sum > BigInt(Number.MAX_SAFE_INTEGER) || sum < BigInt(Number.MIN_SAFE_INTEGER)) {
      blockers.push(`Safe-integer overflow (${inert(source.balance.unit)}): combined balance (${new Intl.NumberFormat("en-US").format(sum)}) exceeds Number.MAX_SAFE_INTEGER.`);
      combinedBalanceLine = `overflow (${formatBigIntAmount(sum, source.balance.unit)} exceeds safe integer limit)`;
    } else {
      combinedBalanceLine = formatBigIntAmount(sum, source.balance.unit);
    }
  }

  const secondaryLines: string[] = [];
  const secondaryUnitsWithBalance: string[] = [];
  const allUnits = [...new Set([...sourceBalances.keys(), ...targetBalances.keys()])];
  const primaryUnits = new Set([source.balance.unit, target.balance.unit]);
  let hasNegativeBalance = source.balance.available < 0 || target.balance.available < 0;
  for (const unit of allUnits) {
    if (primaryUnits.has(unit)) continue;
    const srcEntry = sourceBalances.get(unit);
    const tgtEntry = targetBalances.get(unit);
    const srcSum = srcEntry ? srcEntry.sum : 0n;
    const tgtSum = tgtEntry ? tgtEntry.sum : 0n;
    if (srcSum === 0n && tgtSum === 0n) continue;
    secondaryUnitsWithBalance.push(inert(unit));
    if (srcSum === null || tgtSum === null) {
      blockers.push(`Balance overflow/invalid integer (${inert(unit)}): at least one secondary balance is not a safe integer.`);
      secondaryLines.push(`  - ${inert(unit)}: unavailable (source: ${summarizeUnitBalance(unit, srcEntry)}, target: ${summarizeUnitBalance(unit, tgtEntry)})`);
      continue;
    }
    if (srcSum < 0n || tgtSum < 0n) hasNegativeBalance = true;
    const combined = srcSum + tgtSum;
    if (combined > BigInt(Number.MAX_SAFE_INTEGER) || combined < BigInt(Number.MIN_SAFE_INTEGER)) {
      blockers.push(`Safe-integer overflow (${inert(unit)}): combined secondary balance (${new Intl.NumberFormat("en-US").format(combined)}) exceeds Number.MAX_SAFE_INTEGER.`);
      secondaryLines.push(`  - ${inert(unit)}: overflow (${formatBigIntAmount(combined, unit)} exceeds safe integer limit; source: ${formatBigIntAmount(srcSum, unit)}, target: ${formatBigIntAmount(tgtSum, unit)})`);
    } else {
      secondaryLines.push(`  - ${inert(unit)}: ${formatBigIntAmount(combined, unit)} (source: ${formatBigIntAmount(srcSum, unit)}, target: ${formatBigIntAmount(tgtSum, unit)})`);
    }
  }

  if (sourceReservations > 0 || targetReservations > 0) {
    blockers.push(`Active reservations: source has ${sourceReservations}, target has ${targetReservations}. Wait until every active online reservation is captured or reversed before merging.`);
  }

  const sourceMarketing = marketingAnswer(source, sourceErased);
  const targetMarketing = marketingAnswer(target, targetErased);
  const phoneRestricted = source.refused === "phone" || target.refused === "phone";
  const mergedMarketing = marketingUnion(sourceMarketing, targetMarketing, phoneRestricted);
  const combinedLastVisit = laterIso(source.lastVisitAt, target.lastVisitAt);
  const combinedJoined = earlierIso(source.joinedAt, target.joinedAt);
  const combinedVisits = source.visits.length + target.visits.length;
  const sharedSignal = sharedContactSummary(source, target, sourceErased, targetErased, signals, options.shareContactDetails);

  const warnings: string[] = [];
  if (secondaryUnitsWithBalance.length > 0) {
    warnings.push(`Secondary balance(s) present (${secondaryUnitsWithBalance.join(", ")}). Transfer each non-zero unit separately before closing the source so no balance is stranded.`);
  }
  if (overlappingOrders > 0) {
    warnings.push(`${overlappingOrders} overlapping accrual order record(s) found across both accounts — check for duplicate credits in Admin before transferring balances.`);
  }
  if (hasNegativeBalance) {
    warnings.push("At least one account has a negative balance; verify prior reversals or adjustments before consolidating.");
  }

  const statusLine = blockers.length > 0
    ? `Merge eligibility: BLOCKED (${blockers.length} blocker${blockers.length === 1 ? "" : "s"} found)`
    : "Merge eligibility: READY FOR HUMAN REVIEW (no hard blockers detected)";

  return [
    `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, read-only member merge rehearsal.\n`,
    ...cautions,
    `Source (merge from): ${guestLabel(source, sourceErased, options)} | status: ${statusDisplay(source, sourceErased)} | joined: ${dateOf(source.joinedAt)} | apple_private_relay: ${sourceRelay}`,
    `Target (keep): ${guestLabel(target, targetErased, options)} | status: ${statusDisplay(target, targetErased)} | joined: ${dateOf(target.joinedAt)} | apple_private_relay: ${targetRelay}`,
    `Shared contact signal: ${sharedSignal}`,
    "",
    statusLine,
    ...(blockers.length > 0 ? ["Blockers:", ...blockers.map((blocker) => `- ${blocker}`)] : []),
    ...(warnings.length > 0 ? ["Warnings:", ...warnings.map((warning) => `- ${warning}`)] : []),
    "",
    "Union preview (read-only):",
    `- Combined available balance: ${combinedBalanceLine} (source: ${safeAmountOf(source.balance.available, source.balance.unit)}, target: ${safeAmountOf(target.balance.available, target.balance.unit)})`,
    ...(secondaryLines.length > 0 ? ["- Secondary balances (combined):", ...secondaryLines] : []),
    `- Active reservations: ${sourceReservations + targetReservations} total (source: ${sourceReservations}, target: ${targetReservations})`,
    `- Issued rewards (combined): ${formatRewardCounts(combinedRewards)}`,
    `  - Source issued rewards: ${formatRewardCounts(sourceRewards)}`,
    `  - Target issued rewards: ${formatRewardCounts(targetRewards)}`,
    `- Visits: ${combinedVisits} total (source: ${source.visits.length}, target: ${target.visits.length}) | earliest join: ${dateOf(combinedJoined)} | combined last visit: ${combinedLastVisit ? dateOf(combinedLastVisit) : "none"}`,
    `- Marketing consent union: ${mergedMarketing.answer} (source: ${marketingDisplay(source, sourceErased)}, target: ${marketingDisplay(target, targetErased)}). ${mergedMarketing.note}`,
    "",
    "Manual / Admin consolidation checklist:",
    "Note: OpenRegulars has no one-click automated merge endpoint yet (no /admin/api/v1/members/merge route). Consolidation requires explicit Admin/API steps with idempotency keys:",
    "1. Verify ownership of both accounts out-of-band in Admin (order history, contact details, or receipt proof — never rely on first name alone).",
    "2. Resolve every active online reservation (capture or reverse each before moving balances or rewards).",
    "3. Inspect duplicate rewards, overlapping orders, or prior adjustments to avoid double-crediting.",
    "4. Debit source first, confirm success, then credit target (using separate idempotency keys in the same unit, repeating for every non-zero secondary balance unit).",
    "5. Cancel transferable active issued rewards on source and reissue on target with new idempotency keys. Avoid PII in cancellation_reason on issued rewards and reason on manual adjustments — neither is cleared on erasure.",
    "6. Preserve marketing consent strictly (never upgrade no -> yes or not asked -> yes; keep linked phone restrictions).",
    "7. Close the source account in Admin (POST /admin/api/v1/members/cancel), retaining its ledger history closed. Permanent losses to confirm first: (a) source login identity stays bound to the closed account (future enroll returns HTTP 409 member_not_active lockout); (b) paid membership attributes (attributes.membership) are not transferred automatically; (c) Tier progress is not transferred and is lost unless reconciled.",
    "8. Re-verify the target account's balances (every unit), issued rewards, and marketing status in Admin.",
    "",
    MERGE_READ_ONLY_FOOTER
  ].join("\n");
}

function actionDetails(
  action: LifecycleAction,
  guest: GuestFacts,
  erased: boolean,
  activeReservations: number
): { validity: string; reversibility: string; lines: string[] } {
  const status = guest.status;
  if (action === "suspend") {
    const validity = erased
      ? "INVALID — erased accounts are permanently closed and cannot be suspended."
      : status === "closed"
        ? "INVALID — closed accounts cannot be suspended."
        : status === "suspended"
          ? "NO-OP — account is already suspended."
          : "ELIGIBLE CONCEPTUALLY — protocol schema supports \"suspended\", but OpenRegulars has no Admin suspend endpoint yet.";
    return {
      validity,
      reversibility: "Reversible (suspended -> active), once supported by an Admin/server transition.",
      lines: [
        "- Protocol status support: Member.status allows \"active\" | \"suspended\" | \"closed\" (packages/protocol/src/member.ts).",
        "- Verified engine behavior when status is \"suspended\": activeMember() fails with member_not_active on getAccount, listLedger, evaluate, postAccrual, issueReward, listIssuedRewards, reserve, adjustOrder, and postManualAdjustment; re-enrolling an existing suspended identity fails with HTTP 409 member_not_active.",
        "- Verified server gaps:",
        "  - There is currently no Admin API endpoint or LoyaltyEngine method to transition a member to \"suspended\".",
        "  - capture, reverse, and cancelIssuedReward do NOT call activeMember(), so existing reservations can still be captured or reversed and issued rewards can still be cancelled while suspended.",
        "  - setMarketingConsent and engagement-recheck.ts check status === \"closed\" / status !== \"closed\", NOT \"suspended\" (whereas campaigns.ts can filter by statuses).",
        ...(activeReservations > 0
          ? [`- Active reservations warning: ${activeReservations} active reservation(s) exist; decide whether to capture or reverse each.`]
          : [])
      ]
    };
  }

  if (action === "reactivate") {
    const validity = erased
      ? "INVALID — erased accounts cannot be reactivated (identity and PII were permanently removed)."
      : status === "closed"
        ? "INVALID — closed accounts cannot be reactivated (POST /admin/api/v1/members/cancel is irreversible)."
        : status === "active"
          ? "NO-OP — account is already active."
          : "ELIGIBLE CONCEPTUALLY (from suspended only) — OpenRegulars has no Admin reactivate endpoint yet.";
    return {
      validity,
      reversibility: "Only valid from suspended -> active. Never reverses close or erase.",
      lines: [
        "- Verified engine behavior: enroll refuses to silently re-open suspended or closed identities (HTTP 409 member_not_active).",
        "- Verified server gap: there is currently no Admin API endpoint or LoyaltyEngine method to reactivate a suspended member.",
        "- Consent rule: reactivation must never reset a recorded marketing opt-out (no stays no)."
      ]
    };
  }

  if (action === "close") {
    const validity = erased
      ? "NO-OP (ALREADY CLOSED AND ERASED) — erasure is irreversible and cannot be undone."
      : status === "closed"
        ? "NO-OP (IDEMPOTENT) — account is already closed."
        : "ELIGIBLE — Admin endpoint: POST /admin/api/v1/members/cancel.";
    return {
      validity,
      reversibility: "Irreversible status change (closed cannot be reopened).",
      lines: [
        "- Matches POST /admin/api/v1/members/cancel -> engine.cancelMember(member_id) (packages/server/src/server.ts, packages/reference/src/engine.ts).",
        "- Sets member.status = \"closed\" (idempotent when already closed). Ledger history, balances, and identities are retained.",
        "- Protocol writes and reads guarded by activeMember() fail with member_not_active: getAccount, listLedger, evaluate, postAccrual, issueReward, listIssuedRewards, reserve, adjustOrder, and postManualAdjustment. Re-enrolling the same identity fails with HTTP 409 member_not_active.",
        "- Caveat: capture, reverse, and cancelIssuedReward do NOT call activeMember(), so resolve active reservations and issued rewards explicitly.",
        "- Marketing: setMarketingConsent(member_id, true) fails with HTTP 409 member_not_active; outreach and rechecks exclude closed accounts (Marketing messages: no).",
        ...(activeReservations > 0
          ? [`- Active reservations warning: ${activeReservations} active reservation(s) exist; capture or reverse them before closing.`]
          : [])
      ]
    };
  }

  const validity = erased
    ? "ALREADY ERASED — lip-erasure marker is already on record. Verify full completion in Admin via POST /admin/api/v1/members/inspect."
    : "ELIGIBLE — Admin endpoint: POST /admin/api/v1/members/erase.";
  return {
    validity,
    reversibility: "Irreversible PII removal.",
    lines: [
      "- Matches POST /admin/api/v1/members/erase -> engine.eraseMember(member_id) plus forgetMembers across customerData, webhookManager, and engagement (packages/server/src/server.ts).",
      "- Sets member.status = \"closed\", replaces identities with the single lip-erasure marker (issuer: \"lip-erasure\", type: \"loyalty_id\", value: member_id), deletes member.attributes, and scrubs cached member snapshots from idempotency records.",
      "- Removes customer-data profile and clears event properties to {} (events retain pseudonymous member_id for reporting).",
      "- Drops enrollment events from pending webhook deliveries and webhook history, and strips erased guest details from engagement message jobs.",
      "- Retains original member_id, balances, and immutable ledger history under that pseudonymous ID. If member_id itself is or contains personal data (for example, a phone number or email address), it persists unchanged in the ledger and the lip-erasure marker.",
      "- Admin verification: POST /admin/api/v1/members/inspect checks engine.inspectMemberErasure and that customerData, webhookManager, and engagement no longer hold details.",
      "- Important gaps & warnings:",
      "  - Free-text cancellation_reason on issued rewards is NOT cleared by eraseMember (MCP strips it from tool output, but avoid storing PII there).",
      "  - Free-text reason on manual adjustments in the ledger is NOT cleared by eraseMember.",
      "  - AI conversation history, prompts, and logs outside OpenRegulars are NOT erased by this action and must be handled separately.",
      "  - setMemberMembership fails with HTTP 409 member_not_active on erased members.",
      ...(activeReservations > 0
        ? [`- Active reservations warning: ${activeReservations} active reservation(s) exist; resolve them before erasing.`]
        : [])
    ]
  };
}

export function planMemberLifecycle(
  snapshot: GuestSnapshot,
  summary: GuestSummary,
  query: string,
  action: LifecycleAction,
  options: LifecycleToolOptions
): string {
  const resolved = resolveGuest(summary, query, options, "lip_member_lifecycle_plan");
  if (resolved.kind === "text") {
    return `${GUEST_TEXT_NOTICE}\n${resolved.body}\n\n${LIFECYCLE_READ_ONLY_FOOTER}`;
  }

  const { guest, caution } = resolved;
  const nowMs = summary.at.getTime();
  const erased = isErasedMember(
    snapshot.members.find(({ member }) => member.member_id === guest.memberId)
      ?? { member: { member_id: guest.memberId, status: guest.status, joined_at: guest.joinedAt }, balance: guest.balance }
  );
  const reservedIds = reservedIssuedRewardIds(snapshot);
  const rewards = countIssuedRewards(snapshot, guest.memberId, reservedIds, nowMs);
  const activeReservations = activeReservationsCount(snapshot, guest.memberId, nowMs);
  const marketing = marketingDisplay(guest, erased);
  const details = actionDetails(action, guest, erased, activeReservations);
  const balances = balancesByUnit(snapshot, guest.memberId, guest.balance);
  const secondaryBalances = [...balances.entries()]
    .filter(([unit, entry]) => unit !== guest.balance.unit && (entry.sum === null || entry.sum !== 0n))
    .map(([unit, entry]) => summarizeUnitBalance(unit, entry));

  return [
    `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, read-only lifecycle rehearsal for action "${action}".\n`,
    ...caution,
    `Guest: ${guestLabel(guest, erased, options)}`,
    `Current status: ${statusDisplay(guest, erased)} | Joined: ${dateOf(guest.joinedAt)}`,
    `Balance: ${safeAmountOf(guest.balance.available, guest.balance.unit)}`,
    ...(secondaryBalances.length > 0 ? [`Secondary balances: ${secondaryBalances.join(", ")}`] : []),
    `Issued rewards: ${formatRewardCounts(rewards)}`,
    `Active reservations: ${activeReservations}`,
    `Visits: ${guest.visits.length} (last visit: ${guest.lastVisitAt ? dateOf(guest.lastVisitAt) : "none"})`,
    `Marketing messages: ${marketing}`,
    "",
    `Action: ${action}`,
    `Transition check: ${details.validity}`,
    `Reversibility: ${details.reversibility}`,
    "Impact & verified server behavior:",
    ...details.lines,
    "",
    LIFECYCLE_READ_ONLY_FOOTER
  ].join("\n");
}

/** Read-only member merge rehearsal and lifecycle impact planning tools. */
export function registerLifecycleTools(
  server: McpServer,
  options: LifecycleToolOptions,
  load: () => Promise<{ snapshot: GuestSnapshot; summary: GuestSummary }>
): void {
  server.registerTool(
    "lip_plan_member_merge",
    {
      description: `Read-only rehearsal of merging a source guest account into a target guest account (pre-merge checks, exact BigInt balance sum, reward counts, strict opt-out-wins marketing consent union, shared-contact/Private Relay signals without leaking held-back contacts, and manual Admin checklist). Never merges or modifies accounts; OpenRegulars has no automated merge endpoint yet. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({
        source_guest: z.string().max(200).describe("Source account to merge from (session reference or first name)"),
        target_guest: z.string().max(200).describe("Target account to keep (session reference or first name)")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ source_guest: sourceGuest, target_guest: targetGuest }) => {
      const { snapshot, summary } = await load();
      return text(planMemberMerge(snapshot, summary, sourceGuest, targetGuest, options));
    }
  );

  server.registerTool(
    "lip_member_lifecycle_plan",
    {
      description: `Read-only rehearsal of a member lifecycle action (suspend, reactivate, close, or erase) grounded in real OpenRegulars server behavior. Shows current balance, rewards, reservations, visits, marketing answer, reversibility, validity, and verified server gaps. Never mutates state; a human performs lifecycle actions in Admin. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({
        guest: z.string().max(200).describe("Session reference or first name"),
        action: z.enum(["suspend", "reactivate", "close", "erase"]).describe("Lifecycle action to rehearse")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ guest, action }) => {
      const { snapshot, summary } = await load();
      return text(planMemberLifecycle(snapshot, summary, guest, action, options));
    }
  );
}
