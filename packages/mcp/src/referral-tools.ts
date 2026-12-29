import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  identitySignals,
  isErasedMember,
  type GuestFacts,
  type GuestSnapshot,
  type GuestSummary
} from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, firstNameOf, guestText, inert, type GuestRefs } from "./guest-text.js";
import { resolveGuest } from "./guest-tools.js";

const WHERE_RESULTS_GO = "Results go to the AI app you use and to whoever runs it.";
const MAX_REFERRALS_CAP = 1_000;
const MAX_WINDOW_DAYS = 3_650;
const ISO_CURRENCY = /^[A-Z]{3}$/;
const REFERRAL_UNITS = ["points", "stamps", "visits", "credits"] as const;
const READ_ONLY_FOOTER =
  "Read-only: no bonus was credited, no reward was issued, no message was sent, and no accounts were modified. " +
  "OpenRegulars /lip/v1 does not yet persist referral attribution natively; execute qualifying bonuses via your app/BFF + POST /lip/v1/ledger/manual-adjustments (using stable idempotency keys) or issued rewards in Admin.";
const CONTACT_SHARING_OMISSION_NOTE =
  "Contact matching omitted because contact sharing is on and at least one guest is held back (has not agreed to marketing, is closed, or shares a contact with an opted-out guest). Review in Admin or turn contact sharing off to run email/phone collision checks.";

export type ReferralUnit = (typeof REFERRAL_UNITS)[number];

export interface ReferralToolOptions {
  shareContactDetails: boolean;
  refs: GuestRefs;
}

export interface ReferralContext {
  snapshot: GuestSnapshot;
  summary: GuestSummary;
}

export interface ReferralRuleInput {
  advocate_bonus: number;
  referee_bonus: number;
  unit: ReferralUnit;
  min_qualifying_order_minor_units: number;
  currency: string;
  max_referrals_per_advocate: number;
  lookback_window_days?: number | undefined;
  expiry_days?: number | undefined;
}

function getSupportedCurrencies(): Set<string> | undefined {
  try {
    const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    return typeof supported === "function" ? new Set(supported("currency")) : undefined;
  } catch {
    return undefined;
  }
}

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });

function dateOf(value: string | Date): string {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(value));
}

/** Formats an arbitrary-precision integer with thousands separators without converting to Number. */
function formatBigInt(value: bigint): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return negative ? `-${grouped}` : grouped;
}

function unitLabel(amount: bigint, unit: ReferralUnit): string {
  return `${formatBigInt(amount)} ${amount === 1n ? unit.replace(/s$/, "") : unit}`;
}

function marketingAnswer({ status, marketingConsent, refused }: GuestFacts): "yes" | "no" | "not asked" | "by email only" {
  if (status === "closed" || marketingConsent === false || refused === "all") return "no";
  if (marketingConsent === undefined) return "not asked";
  return refused === "phone" ? "by email only" : "yes";
}

function heldBack(guest: GuestFacts): boolean {
  return guest.status === "closed" || guest.marketingConsent !== true || guest.refused !== undefined;
}

function displayLabel(guest: GuestFacts, erased: boolean, refs: GuestRefs): string {
  const first = erased ? undefined : firstNameOf(guest.name);
  const name = first ? guestText(first) : "No name on record";
  return `${name} (reference ${refs.refFor(guest.memberId)})`;
}

function validateCurrency(currency: string): string | undefined {
  if (typeof currency !== "string" || !ISO_CURRENCY.test(currency)) {
    return "currency must be a valid uppercase 3-letter circulating ISO-4217 code (for example USD, EUR, GBP, JPY, AED).";
  }
  const supported = getSupportedCurrencies();
  if (!supported) {
    return "currency cannot be verified because Intl.supportedValuesOf(\"currency\") is unavailable in this runtime (fail closed).";
  }
  if (!supported.has(currency)) {
    return `currency "${inert(currency)}" is not a supported circulating ISO-4217 code (fund/precious-metal codes such as CLF/XAU are excluded).`;
  }
  return undefined;
}

function shareGroupContainsBoth(groups: string[][], firstId: string, secondId: string): boolean {
  for (const group of groups) {
    if (group.includes(firstId) && group.includes(secondId)) return true;
  }
  return false;
}

function marketingReminder(role: string, answer: ReturnType<typeof marketingAnswer>): string | undefined {
  if (answer === "no") return `Do not send referral prompts or marketing messages to the ${role} (marketing answer: no).`;
  if (answer === "by email only") return `Do not text or call the ${role} with referral prompts; email only (marketing answer: by email only).`;
  if (answer === "not asked") return `Do not send unsolicited referral prompts to the ${role} before asking permission (marketing answer: not asked).`;
  return undefined;
}

/** Pure local validator and exact-integer liability simulator for referral program rules. */
export function previewReferralRules(input: ReferralRuleInput): string {
  const errors: string[] = [];

  if (!Number.isSafeInteger(input.advocate_bonus) || input.advocate_bonus < 1) {
    errors.push("advocate_bonus must be a positive safe integer (>= 1).");
  }
  if (!Number.isSafeInteger(input.referee_bonus) || input.referee_bonus < 1) {
    errors.push("referee_bonus must be a positive safe integer (>= 1).");
  }
  if (!REFERRAL_UNITS.includes(input.unit)) {
    errors.push(`unit must be one of: ${REFERRAL_UNITS.join(", ")}.`);
  }
  if (!Number.isSafeInteger(input.min_qualifying_order_minor_units) || input.min_qualifying_order_minor_units < 0) {
    errors.push("min_qualifying_order_minor_units must be a safe integer >= 0.");
  }
  const currencyError = validateCurrency(input.currency);
  if (currencyError) errors.push(currencyError);
  if (
    !Number.isSafeInteger(input.max_referrals_per_advocate)
    || input.max_referrals_per_advocate < 1
    || input.max_referrals_per_advocate > MAX_REFERRALS_CAP
  ) {
    errors.push(`max_referrals_per_advocate must be an integer between 1 and ${MAX_REFERRALS_CAP}.`);
  }
  if (
    input.lookback_window_days !== undefined
    && (!Number.isSafeInteger(input.lookback_window_days) || input.lookback_window_days < 1 || input.lookback_window_days > MAX_WINDOW_DAYS)
  ) {
    errors.push(`lookback_window_days must be an integer between 1 and ${MAX_WINDOW_DAYS}.`);
  }
  if (
    input.expiry_days !== undefined
    && (!Number.isSafeInteger(input.expiry_days) || input.expiry_days < 1 || input.expiry_days > MAX_WINDOW_DAYS)
  ) {
    errors.push(`expiry_days must be an integer between 1 and ${MAX_WINDOW_DAYS}.`);
  }

  if (errors.length > 0) {
    return [
      "PREVIEW ONLY — nothing was saved, credited, issued, or sent. No server call was made.",
      "",
      "## Validation: FAILED",
      ...errors.map((error) => `- ${error}`),
      "",
      "Fix the invalid parameters and run lip_preview_referral_rules again."
    ].join("\n");
  }

  const advocateBonus = BigInt(input.advocate_bonus);
  const refereeBonus = BigInt(input.referee_bonus);
  const maxReferrals = BigInt(input.max_referrals_per_advocate);
  const minSpend = BigInt(input.min_qualifying_order_minor_units);
  const totalPerReferral = advocateBonus + refereeBonus;
  const maxAdvocateEarned = advocateBonus * maxReferrals;
  const maxRefereeIssued = refereeBonus * maxReferrals;
  const worstCaseLiability = totalPerReferral * maxReferrals;

  const minSpendLine = minSpend === 0n
    ? `0 minor units (${input.currency}) — no minimum first-order spend`
    : `${formatBigInt(minSpend)} minor units (${input.currency})`;

  const liabilityScope = input.lookback_window_days !== undefined
    ? `per ${input.lookback_window_days}-day window`
    : "lifetime, no lookback window set";

  const lines = [
    "PREVIEW ONLY — nothing was saved, credited, issued, or sent. No server call was made.",
    "",
    "## Validation: PASSED",
    `- Advocate bonus: ${unitLabel(advocateBonus, input.unit)}`,
    `- Referee bonus: ${unitLabel(refereeBonus, input.unit)}`,
    `- Minimum qualifying first order: ${minSpendLine}`,
    `- Max referrals per advocate: ${formatBigInt(maxReferrals)}`,
    `- Lookback window: ${input.lookback_window_days !== undefined ? `${input.lookback_window_days} day(s)` : "not set (define in BFF)"}`,
    `- Bonus expiry: ${input.expiry_days !== undefined ? `${input.expiry_days} day(s)` : "no expiry specified"}`,
    "",
    "## Exact Cost & Liability (integer / BigInt math, no float drift)",
    `- Total cost per successful referral: ${unitLabel(totalPerReferral, input.unit)} (${formatBigInt(advocateBonus)} advocate + ${formatBigInt(refereeBonus)} referee)`,
    `- Worst-case max liability per advocate (${liabilityScope}): ${unitLabel(worstCaseLiability, input.unit)} across ${formatBigInt(maxReferrals)} referral(s)`,
    `  - Advocate share: ${unitLabel(maxAdvocateEarned, input.unit)}`,
    `  - Referee share: ${unitLabel(maxRefereeIssued, input.unit)}`,
    "",
    "## Anti-Abuse Checklist",
    "- [ ] Block self-referral (advocate and referee must have distinct member IDs).",
    "- [ ] Block duplicate email/phone across advocate and referee.",
    `- [ ] Require qualifying first order${minSpend > 0n ? ` (>= ${formatBigInt(minSpend)} minor units ${input.currency})` : ""} before awarding.`,
    "- [ ] Enforce at most one referral award per referee account.",
    "- [ ] Check for reciprocal A→B / B→A referral loops.",
    "- [ ] Exclude erased, closed, or suspended accounts on either side.",
    `- [ ] Cap awards at ${formatBigInt(maxReferrals)} qualifying referral(s) per advocate${input.lookback_window_days !== undefined ? ` within the ${input.lookback_window_days}-day lookback window` : ""}.`,
    "- [ ] Use two distinct suffixed idempotency keys per referral: `referral:<referral_id>:advocate` and `referral:<referral_id>:referee` (use a stable short referral ID or hash rather than concatenating two raw 128-char member IDs; limits: `adjustment_id` max 128 chars, `context.idempotency_key` 8–255 chars).",
    "",
    "## Protocol Note",
    "OpenRegulars /lip/v1 does not yet persist referral attribution natively (no referral endpoints or attribution records).",
    "Track attribution, caps, and qualifying orders in your app/BFF, then issue each leg separately via POST /lip/v1/ledger/manual-adjustments with all required ManualAdjustmentRequest fields: `context` (including `context.idempotency_key`, 8–255 chars), `member_id`, `program_id`, `adjustment_id` (1–128 chars), `unit`, `amount` (non-zero integer), `classification` (`\"bonus\"` or `\"gift\"`), `reason` (1–255 chars), and `qualifies_for_tier` (boolean), plus optional `expires_at` (RFC 3339 date-time).",
    "Important: the engine rejects units that the live program does not configure, and omitting `expires_at` still applies the program's default expiry policy for that unit."
  ];

  return lines.join("\n");
}

function accountStatusCheck(role: "Advocate" | "Referee", guest: GuestFacts, erased: boolean): { ok: boolean; reason?: string; detail: string } {
  const keyPrefix = role.toLowerCase();
  if (erased) return { ok: false, reason: `${keyPrefix}_erased`, detail: `${role} account is erased.` };
  if (guest.status === "closed") return { ok: false, reason: `${keyPrefix}_closed`, detail: `${role} account is closed.` };
  if (guest.status === "suspended") return { ok: false, reason: `${keyPrefix}_suspended`, detail: `${role} account is suspended.` };
  if (guest.status !== "active") {
    return { ok: false, reason: `${keyPrefix}_inactive`, detail: `${role} account is not active (status: ${inert(guest.status)}).` };
  }
  return { ok: true, detail: `${role} account is active.` };
}

/** Read-only eligibility and anti-abuse check for one candidate (advocate, referee) pair. */
export function checkReferralEligibility(
  snapshot: GuestSnapshot,
  summary: GuestSummary,
  options: ReferralToolOptions,
  advocateQuery: string,
  refereeQuery: string,
  allowExistingReferee = false
): string {
  const heading = `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, read-only referral eligibility check.\n`;
  const erasedIds = new Set(snapshot.members.filter(isErasedMember).map(({ member }) => member.member_id));
  const safeSummary: GuestSummary = {
    ...summary,
    guests: summary.guests.map((guest) => {
      if (!erasedIds.has(guest.memberId) || guest.name === undefined) return guest;
      const { name: _dropped, ...rest } = guest;
      return rest;
    })
  };
  const advResolution = resolveGuest(safeSummary, advocateQuery, options, "lip_check_referral_eligibility");
  const refResolution = resolveGuest(safeSummary, refereeQuery, options, "lip_check_referral_eligibility");

  if (advResolution.kind === "text" || refResolution.kind === "text") {
    const sections = [heading, "Verdict: NEEDS VERIFICATION"];
    if (advResolution.kind === "text") {
      sections.push("", "### Advocate lookup", advResolution.body);
    } else {
      sections.push("", "### Advocate lookup", `Resolved: ${displayLabel(advResolution.guest, erasedIds.has(advResolution.guest.memberId), options.refs)}`);
    }
    if (refResolution.kind === "text") {
      sections.push("", "### Referee lookup", refResolution.body);
    } else {
      sections.push("", "### Referee lookup", `Resolved: ${displayLabel(refResolution.guest, erasedIds.has(refResolution.guest.memberId), options.refs)}`);
    }
    sections.push("", "Resolve both guests to unambiguous session references and call lip_check_referral_eligibility again.", "", READ_ONLY_FOOTER);
    return sections.join("\n");
  }

  const advocate = advResolution.guest;
  const referee = refResolution.guest;
  const advErased = erasedIds.has(advocate.memberId);
  const refErased = erasedIds.has(referee.memberId);

  const blockReasons: string[] = [];
  const checkLines: string[] = [];
  let needsVerification = false;

  // 1. Self-referral block
  const selfReferral = advocate.memberId === referee.memberId;
  if (selfReferral) {
    blockReasons.push("self_referral");
    checkLines.push("- [BLOCK] Self-referral: advocate and referee resolve to the same account.");
  } else {
    checkLines.push("- [PASS] Self-referral: distinct accounts.");
  }

  // 2. Account status checks (erased / closed / suspended / non-active)
  const advStatus = accountStatusCheck("Advocate", advocate, advErased);
  const refStatus = accountStatusCheck("Referee", referee, refErased);
  if (!advStatus.ok) {
    blockReasons.push(advStatus.reason!);
    checkLines.push(`- [BLOCK] Account status: ${advStatus.detail}`);
  }
  if (!refStatus.ok) {
    blockReasons.push(refStatus.reason!);
    checkLines.push(`- [BLOCK] Account status: ${refStatus.detail}`);
  }
  if (advStatus.ok && refStatus.ok) {
    checkLines.push("- [PASS] Account status: both advocate and referee accounts are active.");
  }

  // 3. Referee history check: 0 (pre-first-order) vs 1 (qualifying-order review) vs >1 (repeat guest block)
  // Group accrual rows by order_id (falling back to entry_id) so multi-unit orders count once.
  const visitCount = referee.visits.length;
  const refereeLedger = snapshot.ledger.filter((entry) => entry.member_id === referee.memberId);
  const accrualOrderKeys = new Set(
    refereeLedger
      .filter((entry) => entry.operation === "accrual")
      .map((entry) => (entry.order_id !== undefined ? `order:${entry.order_id}` : `entry:${entry.entry_id}`))
  );
  const accrualOrderCount = accrualOrderKeys.size;
  const nonAccrualEntries = refereeLedger.filter((entry) => entry.operation !== "accrual");
  const manualCount = nonAccrualEntries.filter((entry) => entry.operation === "manual").length;
  const otherNonAccrualCount = nonAccrualEntries.length - manualCount;

  if (visitCount > 1 || accrualOrderCount > 1) {
    if (allowExistingReferee) {
      checkLines.push(`- [PASS] Referee history (override allow_existing_referee: true): existing repeat guest (${visitCount} qualifying visit(s), ${accrualOrderCount} accrual order(s)).`);
    } else {
      blockReasons.push("referee_existing_guest");
      checkLines.push(`- [BLOCK] Referee history: existing repeat guest (${visitCount} qualifying visit(s), ${accrualOrderCount} accrual order(s)). Pass allow_existing_referee: true to override.`);
    }
  } else if (visitCount === 1 || accrualOrderCount === 1) {
    needsVerification = true;
    if (visitCount === 1) {
      checkLines.push(`- [NEEDS VERIFICATION] Referee history: 1 qualifying visit (${accrualOrderCount} accrual order) — ready for qualifying-order review (order value and timing not checked from this snapshot).`);
    } else {
      checkLines.push("- [NEEDS VERIFICATION] Referee history: 0 net qualifying visits, 1 accrual order (zero-amount, reversed, or refunded) — verify order status in Admin before awarding.");
    }
  } else {
    checkLines.push("- [PASS] Referee history: pre-first-order (qualifying first order not yet recorded; 0 qualifying visits, 0 accrual orders).");
  }

  if (nonAccrualEntries.length > 0) {
    needsVerification = true;
    const detailParts = [
      ...(manualCount > 0 ? [`${manualCount} manual`] : []),
      ...(otherNonAccrualCount > 0 ? [`${otherNonAccrualCount} other`] : [])
    ];
    checkLines.push(`- [NEEDS VERIFICATION] Referee non-accrual ledger history: ${nonAccrualEntries.length} non-accrual entry/entries (${detailParts.join(", ")}). Imported/manual balances or adjustments may indicate an existing guest — verify in Admin before awarding.`);
  }

  // 4. Shared email / phone anti-abuse collision using identity_signals
  // Critical privacy invariant: when shareContactDetails=true, never leak contact collisions for held-back guests.
  const contactCheckOmitted = !selfReferral
    && !advErased
    && !refErased
    && options.shareContactDetails
    && (heldBack(advocate) || heldBack(referee));

  if (selfReferral) {
    checkLines.push("- [INFO] Shared email/phone: skipped (same account).");
  } else if (advErased || refErased) {
    checkLines.push("- [INFO] Shared email/phone: skipped (erased account has no identity records on file).");
  } else if (contactCheckOmitted) {
    checkLines.push("- [NEEDS VERIFICATION] Shared email/phone: omitted to protect held-back contact details (see note below).");
  } else {
    const signals = snapshot.identity_signals ?? identitySignals(snapshot);
    const sharedEmail = shareGroupContainsBoth(signals.shared_email_groups, advocate.memberId, referee.memberId);
    const sharedPhone = shareGroupContainsBoth(signals.shared_phone_groups, advocate.memberId, referee.memberId);
    if (sharedEmail) blockReasons.push("shared_email");
    if (sharedPhone) blockReasons.push("shared_phone");
    if (sharedEmail || sharedPhone) {
      const hits = [
        ...(sharedEmail ? ["shared email"] : []),
        ...(sharedPhone ? ["shared phone"] : [])
      ].join(" and ");
      checkLines.push(`- [BLOCK] Shared contact details: ${hits} detected between advocate and referee (raw contact values omitted).`);
    } else {
      checkLines.push("- [PASS] Shared contact details: no shared email or phone collision detected.");
    }
  }

  // 5. Marketing opt-out status & outreach reminders
  const advMarketing = advErased ? "no" : marketingAnswer(advocate);
  const refMarketing = refErased ? "no" : marketingAnswer(referee);
  const reminders = [
    marketingReminder("advocate", advMarketing),
    ...(selfReferral ? [] : [marketingReminder("referee", refMarketing)])
  ].filter((note): note is string => note !== undefined);
  checkLines.push(`- [INFO] Marketing messages: advocate=${advMarketing}, referee=${refMarketing}.`);

  const verdict = blockReasons.length > 0
    ? `BLOCKED (${blockReasons.join(", ")})`
    : contactCheckOmitted || needsVerification
      ? "NEEDS VERIFICATION"
      : "ELIGIBLE FOR MANUAL REVIEW";

  const cautions = [
    ...advResolution.caution.map((c) => `Advocate: ${c}`),
    ...refResolution.caution.map((c) => `Referee: ${c}`)
  ];

  const lines = [
    heading,
    `Verdict: ${verdict}`,
    ...(cautions.length > 0 ? ["", ...cautions] : []),
    "",
    `Advocate: ${displayLabel(advocate, advErased, options.refs)} | status: ${advErased ? "erased" : inert(advocate.status)} | Marketing messages: ${advMarketing}`,
    `Referee: ${displayLabel(referee, refErased, options.refs)} | status: ${refErased ? "erased" : inert(referee.status)} | Marketing messages: ${refMarketing}`,
    "Suggested idempotency keys (one per leg): `referral:<referral_id>:advocate` and `referral:<referral_id>:referee` (use a stable short BFF referral ID or hash; limits: `adjustment_id` max 128 chars, `context.idempotency_key` 8–255 chars)",
    "",
    "## Checks",
    ...checkLines,
    ...(reminders.length > 0 ? ["", "## Outreach Reminders", ...reminders.map((note) => `- ${note}`)] : []),
    ...(contactCheckOmitted ? ["", CONTACT_SHARING_OMISSION_NOTE] : []),
    "",
    "Member IDs, email addresses, and phone numbers are never shown here.",
    READ_ONLY_FOOTER
  ];

  return lines.join("\n");
}

/** Read-only referral rule preview and advocate/referee eligibility tools. */
export function registerReferralTools(
  server: McpServer,
  options: ReferralToolOptions,
  load: () => Promise<ReferralContext>
): void {
  server.registerTool(
    "lip_preview_referral_rules",
    {
      description: "Pure local read-only validator and simulator for a candidate referral program design. Validates bonus bounds, ISO-4217 currency, min qualifying order spend, and per-advocate referral cap (1..1000); computes exact integer/BigInt cost per referral and worst-case liability per advocate; outputs an anti-abuse checklist and notes that OpenRegulars /lip/v1 does not persist referral attribution natively. Saves nothing, credits nothing, and makes no server calls.",
      inputSchema: z.object({
        advocate_bonus: z.number().describe("Positive integer bonus credited to the referring advocate"),
        referee_bonus: z.number().describe("Positive integer bonus credited to the referred guest"),
        unit: z.enum(REFERRAL_UNITS).describe("Loyalty unit for both bonuses"),
        min_qualifying_order_minor_units: z.number().describe("Minimum qualifying first-order total in minor units (0 for no minimum)"),
        currency: z.string().describe("Uppercase 3-letter ISO-4217 currency code (e.g. USD)"),
        max_referrals_per_advocate: z.number().describe("Maximum rewarded referrals per advocate (1..1000)"),
        lookback_window_days: z.number().optional().describe("Optional attribution lookback window in days (1..3650)"),
        expiry_days: z.number().optional().describe("Optional bonus expiration window in days (1..3650)")
      }),
      annotations: { readOnlyHint: true }
    },
    async (input) => text(previewReferralRules(input))
  );

  server.registerTool(
    "lip_check_referral_eligibility",
    {
      description: `Read-only referral eligibility and anti-abuse check for one (advocate, referee) pair. Checks self-referral, erased/closed/suspended status, referee order history (0 = pre-first-order, 1 = qualifying-order review, >1 = repeat guest blocked unless allow_existing_referee is true, non-accrual/manual history = needs verification), shared email/phone collisions (without leaking raw contacts, and omitting checks for held-back guests when contact sharing is on), and marketing opt-out reminders. Never credits bonuses or modifies accounts. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({
        advocate: z.string().min(1).max(200).describe("Advocate guest session reference (guest-...) or first name"),
        referee: z.string().min(1).max(200).describe("Referee guest session reference (guest-...) or first name"),
        allow_existing_referee: z.boolean().optional().describe("Allow referees who already have visit/accrual history (defaults to false)")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ advocate, referee, allow_existing_referee: allowExistingReferee }) => {
      const { snapshot, summary } = await load();
      return text(checkReferralEligibility(snapshot, summary, options, advocate, referee, allowExistingReferee ?? false));
    }
  );
}
