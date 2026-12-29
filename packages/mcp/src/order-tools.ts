import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { amountOf, refusedContacts, type RefusedContacts } from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, firstNameOf, guestText, inert, isGuestRef, type GuestRefs } from "./guest-text.js";
import { digitsOf, plainText } from "./plain-text.js";

const ORDER_CHANNELS = [
  "counter",
  "drive_thru",
  "kiosk",
  "web",
  "mobile",
  "pickup",
  "delivery",
  "catering",
  "third_party",
  "other"
] as const;

const time = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const moneySchema = z.object({ amount: z.number(), currency: z.string() });
const balanceSchema = z.object({
  unit: z.string(),
  available: z.number(),
  amount: z.number().optional(),
  reserved: z.number().optional()
});
const membershipPolicySchema = z.object({
  plans: z.array(z.object({ plan_id: z.string(), name: z.string().transform(inert) }))
});

// Strict allow-list for the Admin snapshot: staff accounts, API keys, webhook
// addresses, guest notes, and coupon/QR artifacts are dropped before any tool runs.
const orderSnapshotSchema = z.object({
  generated_at: time,
  program: z.object({
    name: z.string().transform(inert),
    currency: z.string().optional(),
    earning: z.object({
      rate: z.object({
        unit: z.string(),
        amount: z.number().optional(),
        spend: moneySchema.optional()
      }),
      minimum_eligible_spend: moneySchema.optional(),
      eligible_channels: z.array(z.string()).optional(),
      exclusions: z.object({
        product_ids: z.array(z.string()).optional(),
        category_ids: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
        line_kinds: z.array(z.string()).optional()
      }).optional()
    }),
    account_earning: z.array(z.object({
      unit: z.string(),
      mode: z.enum(["spend", "per_order"]),
      amount: z.number(),
      spend: moneySchema.optional(),
      multiplier_eligible: z.boolean().optional()
    })).optional(),
    rewards: z.array(z.object({
      reward_id: z.string(),
      name: z.string().transform(inert),
      cost: z.object({ amount: z.number(), unit: z.string() }),
      available_from: time.optional(),
      available_until: time.optional(),
      metadata: z.object({
        membership_plan_ids: z.array(z.string()).optional()
      }).optional()
    })),
    metadata: z.object({
      membership: membershipPolicySchema.optional(),
      membership_policy: membershipPolicySchema.optional()
    }).optional()
  }),
  program_management: z.object({
    active_program: z.object({
      currency: z.string().optional(),
      earning_policy: z.object({
        minimum_eligible_spend_minor_units: z.number().optional(),
        eligible_channels: z.array(z.string()).optional(),
        excluded_product_ids: z.array(z.string()).optional(),
        excluded_category_ids: z.array(z.string()).optional(),
        excluded_tags: z.array(z.string()).optional(),
        excluded_line_kinds: z.array(z.string()).optional()
      }).optional(),
      membership_policy: membershipPolicySchema.optional()
    }).optional()
  }).optional(),
  members: z.array(z.object({
    member: z.object({
      member_id: z.string(),
      status: z.string(),
      joined_at: time,
      identities: z.array(z.object({ issuer: z.string().optional() })).optional(),
      attributes: z.object({
        name: z.unknown().optional(),
        email: z.unknown().optional(),
        phone: z.unknown().optional(),
        marketing_consent: z.unknown().optional(),
        membership: z.object({
          status: z.string().optional(),
          plan_id: z.string().optional(),
          valid_until: z.string().optional()
        }).optional()
      }).optional()
    }),
    balance: balanceSchema,
    balances: z.array(balanceSchema).optional()
  })),
  ledger: z.array(z.object({
    entry_id: z.string(),
    member_id: z.string(),
    operation: z.string(),
    amount: z.number(),
    unit: z.string().optional(),
    occurred_at: time,
    related_entry_id: z.string().optional(),
    order_id: z.string().optional(),
    location_id: z.string().optional(),
    adjustment_id: z.string().optional(),
    reservation_id: z.string().optional(),
    classification: z.string().optional(),
    reason: z.string().optional()
  })),
  reservations: z.array(z.object({
    reservation_id: z.string(),
    redemption_id: z.string(),
    member_id: z.string(),
    reward_id: z.string(),
    issued_reward_id: z.string().optional(),
    order_id: z.string(),
    status: z.string(),
    cost: z.object({ amount: z.number(), unit: z.string() }),
    created_at: time,
    expires_at: time,
    captured_at: time.optional(),
    reversed_at: time.optional()
  })).default([]),
  issued_rewards: z.array(z.object({
    issued_reward_id: z.string().optional(),
    member_id: z.string(),
    reward_id: z.string(),
    status: z.string(),
    expires_at: z.string().optional()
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
  })
});

export type OrderSnapshot = z.infer<typeof orderSnapshotSchema> & {
  refused_contacts?: RefusedContacts;
};

export interface OrderToolOptions {
  shareContactDetails: boolean;
  refs: GuestRefs;
}

export interface ExplainOrderInput {
  order_total_minor_units: number;
  channel: (typeof ORDER_CHANNELS)[number];
  guest?: string | undefined;
  reward_name?: string | undefined;
}

/** Parses and scrubs an Admin snapshot to the minimal read-only order/reward fields. */
export function parseOrderSnapshot(raw: unknown, keepContactDetails: boolean): OrderSnapshot {
  const parsed = orderSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("This OpenRegulars server did not answer in a way the order tools understand. Update OpenRegulars and the assistant connection to the same version.");
  }
  if (keepContactDetails) return parsed.data;
  return {
    ...parsed.data,
    refused_contacts: refusedContacts(parsed.data),
    members: parsed.data.members.map(({ member, balance, balances }) => ({
      member: {
        ...member,
        ...(member.attributes ? { attributes: { ...member.attributes, email: undefined, phone: undefined } } : {})
      },
      balance,
      ...(balances ? { balances } : {})
    })),
    customer_data: {
      profiles: parsed.data.customer_data.profiles.map(({ member_id, display_name, consent }) => ({
        member_id,
        display_name,
        consent
      }))
    }
  };
}

type OrderMember = OrderSnapshot["members"][number];
type OrderProfile = OrderSnapshot["customer_data"]["profiles"][number];

const count = (amount: number, one: string, many: string) =>
  `${new Intl.NumberFormat("en-US").format(amount)} ${amount === 1 ? one : many}`;

const signed = (amount: number, unit: string) =>
  `${amount > 0 ? "+" : ""}${amountOf(amount, unit)}`;

function formatMoney(minorUnits: number, currency: string): string {
  try {
    const formatter = new Intl.NumberFormat("en-US", { style: "currency", currency });
    const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
    return formatter.format(minorUnits / 10 ** digits);
  } catch {
    return `${minorUnits} ${currency} minor units`;
  }
}

function isErased(entry: OrderMember | undefined): boolean {
  return Boolean(entry?.member.identities?.some(({ issuer }) => issuer === "lip-erasure"));
}

function consentOf(profile: OrderProfile | undefined, recorded: unknown): boolean | undefined {
  const answers = [profile?.consent.source === "not_asked" ? undefined : profile?.consent.marketing, recorded]
    .filter((answer): answer is boolean => typeof answer === "boolean");
  return answers.length > 0 ? answers.every(Boolean) : undefined;
}

const rawText = (value: unknown) =>
  typeof value === "number" ? String(value) : typeof value === "string" && value ? value : undefined;

const sameNumber = (left: string, right: string) => left !== "" && left.slice(-10) === right.slice(-10);

function nameForMember(entry: OrderMember | undefined, profile: OrderProfile | undefined): string {
  if (!entry || isErased(entry)) return "No name on record";
  const recorded = typeof entry.member.attributes?.name === "string" && entry.member.attributes.name.trim()
    ? entry.member.attributes.name
    : undefined;
  const first = firstNameOf(profile?.display_name ?? recorded);
  return first ? guestText(first) : "No name on record";
}

function guestLabel(
  memberId: string,
  membersById: Map<string, OrderMember>,
  profilesById: Map<string, OrderProfile>,
  refs: GuestRefs
): string {
  const member = membersById.get(memberId);
  const profile = member && !isErased(member) ? profilesById.get(memberId) : undefined;
  return `${nameForMember(member, profile)} (reference ${refs.refFor(memberId)})`;
}

function unitDeltas(entries: Array<{ unit?: string | undefined; amount: number }>, defaultUnit: string): Map<string, number> {
  const totals = new Map<string, number>();
  for (const entry of entries) {
    const unit = entry.unit ?? defaultUnit;
    totals.set(unit, (totals.get(unit) ?? 0) + entry.amount);
  }
  return totals;
}

function formatDeltas(totals: Map<string, number>): string {
  if (totals.size === 0) return "0";
  return [...totals.entries()].map(([unit, amount]) => signed(amount, unit)).join(", ");
}

/** Read-only ledger & reservation debugger for a single order ID. */
export function orderLedger(snapshot: OrderSnapshot, orderId: string, options: OrderToolOptions): string {
  const wanted = plainText(orderId);
  if (!wanted) return "Provide a non-empty order_id to inspect its ledger history.";

  const defaultUnit = snapshot.program.earning.rate.unit;
  const membersById = new Map(snapshot.members.map((entry) => [entry.member.member_id, entry]));
  const profilesById = new Map(snapshot.customer_data.profiles.map((profile) => [profile.member_id, profile]));
  const rewardNames = new Map(snapshot.program.rewards.map(({ reward_id, name }) => [reward_id, name]));

  const matchedEntries = new Map(
    snapshot.ledger
      .filter((entry) => entry.order_id === wanted)
      .map((entry) => [entry.entry_id, entry])
  );
  const matchedReservations = new Map(
    snapshot.reservations
      .filter((reservation) => reservation.order_id === wanted)
      .map((reservation) => [reservation.reservation_id, reservation])
  );

  // Follow related_entry_id and reservation_id links to a fixed point so refund/correction chains stay complete.
  let expanded = true;
  while (expanded) {
    expanded = false;
    const parentIds = new Set<string>();
    const linkedReservationIds = new Set<string>();
    for (const entry of matchedEntries.values()) {
      if (entry.related_entry_id) parentIds.add(entry.related_entry_id);
      if (entry.reservation_id) linkedReservationIds.add(entry.reservation_id);
    }
    for (const entry of snapshot.ledger) {
      if (matchedEntries.has(entry.entry_id)) continue;
      const matchesChild = entry.related_entry_id !== undefined && matchedEntries.has(entry.related_entry_id);
      const matchesParent = parentIds.has(entry.entry_id);
      const matchesReservation = entry.reservation_id !== undefined &&
        (matchedReservations.has(entry.reservation_id) || linkedReservationIds.has(entry.reservation_id));
      if (matchesChild || matchesParent || matchesReservation) {
        matchedEntries.set(entry.entry_id, entry);
        expanded = true;
      }
    }
    for (const reservation of snapshot.reservations) {
      if (matchedReservations.has(reservation.reservation_id)) continue;
      if (linkedReservationIds.has(reservation.reservation_id)) {
        matchedReservations.set(reservation.reservation_id, reservation);
        expanded = true;
      }
    }
  }

  if (matchedEntries.size === 0 && matchedReservations.size === 0) {
    return `No ledger entries or reservations found for order ${inert(wanted)}.`;
  }

  const entries = [...matchedEntries.values()].sort((left, right) => {
    const timeDiff = Date.parse(left.occurred_at) - Date.parse(right.occurred_at);
    return timeDiff !== 0 ? timeDiff : left.entry_id.localeCompare(right.entry_id);
  });
  const reservations = [...matchedReservations.values()].sort((left, right) => {
    const timeDiff = Date.parse(left.created_at) - Date.parse(right.created_at);
    return timeDiff !== 0 ? timeDiff : left.reservation_id.localeCompare(right.reservation_id);
  });

  const memberIds = [...new Set([
    ...entries.map((entry) => entry.member_id),
    ...reservations.map((reservation) => reservation.member_id)
  ])];
  const reversalEntries = entries.filter((entry) => entry.operation === "reversal");
  const reversedReservations = reservations.filter((reservation) => reservation.status === "reversed");
  const adjustmentEntries = entries.filter((entry) => entry.operation === "adjustment");
  const redemptionEntries = entries.filter((entry) => entry.operation === "redemption");
  const accrualEntries = entries.filter((entry) => entry.operation === "accrual");
  const netDeltas = unitDeltas(entries, defaultUnit);
  const hasReversal = reversalEntries.length > 0 || reversedReservations.length > 0;
  const hasAdjustment = adjustmentEntries.length > 0;

  const lines: string[] = [
    GUEST_TEXT_NOTICE,
    `Order ledger for ${inert(wanted)} (read-only snapshot as of ${snapshot.generated_at}):`,
    `Guest${memberIds.length === 1 ? "" : "s"}: ${memberIds.map((id) => guestLabel(id, membersById, profilesById, options.refs)).join("; ")}`,
    `Net delta: ${formatDeltas(netDeltas)}`,
    `Reversals: ${hasReversal ? `yes (${count(reversalEntries.length, "reversal entry", "reversal entries")}, ${count(reversedReservations.length, "reversed reservation", "reversed reservations")})` : "no"}`,
    `Adjustments: ${hasAdjustment ? `yes (${count(adjustmentEntries.length, "adjustment", "adjustments")}, delta ${formatDeltas(unitDeltas(adjustmentEntries, defaultUnit))})` : "no"}`
  ];

  if (accrualEntries.length > 0 && redemptionEntries.length > 0) {
    lines.push(
      `Breakdown: earned/adjusted ${formatDeltas(unitDeltas([...accrualEntries, ...adjustmentEntries], defaultUnit))}; redeemed ${formatDeltas(unitDeltas(redemptionEntries, defaultUnit))}`
    );
  }

  if (reservations.length > 0) {
    lines.push("", `Reservations (${reservations.length}):`);
    for (const reservation of reservations) {
      const rewardName = rewardNames.get(reservation.reward_id) ?? inert(reservation.reward_id);
      const timing = reservation.captured_at
        ? `captured ${reservation.captured_at}`
        : reservation.reversed_at
          ? `reversed ${reservation.reversed_at}`
          : `expires ${reservation.expires_at}`;
      lines.push(
        `- ${inert(reservation.reservation_id)} | status: ${inert(reservation.status)} | reward: ${rewardName} | cost: ${amountOf(reservation.cost.amount, reservation.cost.unit)} | created ${reservation.created_at} | ${timing}`
      );
    }
  }

  if (entries.length > 0) {
    lines.push("", `Ledger entries (${entries.length}), oldest first:`);
    for (const entry of entries) {
      const unit = entry.unit ?? defaultUnit;
      const details = [
        inert(entry.entry_id),
        `operation: ${inert(entry.operation)}`,
        `amount: ${signed(entry.amount, unit)}`,
        `occurred_at: ${entry.occurred_at}`,
        ...(entry.order_id === wanted ? [] : ["linked via related/reservation"]),
        ...(entry.related_entry_id ? [`related_entry_id ${inert(entry.related_entry_id)}`] : []),
        ...(entry.reservation_id ? [`reservation_id ${inert(entry.reservation_id)}`] : []),
        ...(entry.adjustment_id ? [`adjustment_id ${inert(entry.adjustment_id)}`] : []),
        ...(entry.location_id ? [`location: ${inert(entry.location_id)}`] : []),
        ...(entry.classification ? [`classification: ${inert(entry.classification)}`] : []),
        ...(entry.reason ? [`reason: ${guestText(entry.reason)}`] : [])
      ];
      lines.push(`- ${details.join(" | ")}`);
    }
  }

  return lines.join("\n");
}

function estimateUnitAmount(
  unit: string,
  orderMinorUnits: number,
  amount: number,
  spendMinorUnits: number | undefined,
  mode: "spend" | "per_order"
): number | undefined {
  if (mode === "per_order" || unit === "visits" || unit === "stamps") return amount;
  if (!spendMinorUnits || spendMinorUnits <= 0) return undefined;
  const computed = Number((BigInt(Math.max(0, orderMinorUnits)) * BigInt(amount)) / BigInt(spendMinorUnits));
  return Number.isSafeInteger(computed) ? computed : undefined;
}

function resolveMember(
  snapshot: OrderSnapshot,
  query: string,
  options: OrderToolOptions
): { member?: OrderMember; message?: string } {
  const wanted = plainText(query).toLowerCase();
  if (!wanted) return { message: "No guest matches that reference or first name." };

  const profilesById = new Map(snapshot.customer_data.profiles.map((profile) => [profile.member_id, profile]));
  const refused = snapshot.refused_contacts ?? refusedContacts(snapshot);
  const refusedSet = new Set([...refused.all, ...refused.phone]);
  const byReference = isGuestRef(wanted);
  const firstName = firstNameOf(wanted) ?? "";
  const memberFirstName = (entry: OrderMember) => {
    if (isErased(entry)) return "";
    const profile = profilesById.get(entry.member.member_id);
    const recorded = typeof entry.member.attributes?.name === "string" ? entry.member.attributes.name : undefined;
    return (firstNameOf(profile?.display_name ?? recorded) ?? "").toLowerCase();
  };
  const partial = byReference || firstName === ""
    ? []
    : snapshot.members.filter((entry) => memberFirstName(entry).includes(firstName));
  const exact = partial.filter((entry) => memberFirstName(entry) === firstName);
  const named = new Set(exact.length > 0 ? exact : partial);
  const byContact = (entry: OrderMember) => {
    if (!options.shareContactDetails || isErased(entry) || refusedSet.has(entry.member.member_id)) return false;
    const profile = profilesById.get(entry.member.member_id);
    if (entry.member.status === "closed" || consentOf(profile, entry.member.attributes?.marketing_consent) !== true) {
      return false;
    }
    const email = plainText(profile?.email || rawText(entry.member.attributes?.email)).toLowerCase();
    const phone = digitsOf(profile?.phone || rawText(entry.member.attributes?.phone));
    return (email !== "" && wanted === email) || sameNumber(digitsOf(wanted), phone);
  };
  const found = snapshot.members.filter((entry) => byReference
    ? options.refs.refFor(entry.member.member_id) === wanted
    : named.has(entry) || byContact(entry));

  if (byReference && found.length === 0) {
    return {
      message: "That guest reference is not from this session. References are made new each time the assistant connects. Look the guest up by first name or call lip_guests_worth_a_look."
    };
  }
  if (found.length === 0) return { message: "No guest matches that reference or first name." };
  if (found.length > 1) {
    return {
      message: [
        GUEST_TEXT_NOTICE,
        `${found.length} guests match. Which one?`,
        ...found.slice(0, 25).map((entry) => `- ${guestLabel(entry.member.member_id, new Map([[entry.member.member_id, entry]]), profilesById, options.refs)}`),
        ...(found.length > 25 ? [`and ${found.length - 25} more.`] : []),
        "Call lip_explain_order again with one reference."
      ].join("\n")
    };
  }
  return { member: found[0]! };
}

function balancesByUnit(entry: OrderMember): Map<string, { available: number; reserved: number }> {
  const map = new Map<string, { available: number; reserved: number }>();
  for (const b of entry.balances ?? [entry.balance]) {
    map.set(b.unit, { available: b.available, reserved: b.reserved ?? 0 });
  }
  return map;
}

/** Read-only checkout & reward eligibility explainer using the live program snapshot. */
export function explainOrder(
  snapshot: OrderSnapshot,
  input: ExplainOrderInput,
  options: OrderToolOptions
): string {
  const now = Date.parse(snapshot.generated_at);
  const activeProgram = snapshot.program_management?.active_program;
  const currency = snapshot.program.currency ?? activeProgram?.currency;
  const earning = snapshot.program.earning;
  const eligibleChannels = earning.eligible_channels ?? activeProgram?.earning_policy?.eligible_channels;
  const minSpendMinor = earning.minimum_eligible_spend?.amount ?? activeProgram?.earning_policy?.minimum_eligible_spend_minor_units;
  const minSpendCurrency = earning.minimum_eligible_spend?.currency ?? currency;
  const membershipPolicy = snapshot.program.metadata?.membership
    ?? snapshot.program.metadata?.membership_policy
    ?? activeProgram?.membership_policy;
  const exclusions = earning.exclusions ?? (activeProgram?.earning_policy ? {
    product_ids: activeProgram.earning_policy.excluded_product_ids,
    category_ids: activeProgram.earning_policy.excluded_category_ids,
    tags: activeProgram.earning_policy.excluded_tags,
    line_kinds: activeProgram.earning_policy.excluded_line_kinds
  } : undefined);

  const lines: string[] = [
    GUEST_TEXT_NOTICE,
    `Order explanation for ${snapshot.program.name} (as of ${snapshot.generated_at}, read-only):`,
    `Order total: ${currency ? formatMoney(input.order_total_minor_units, currency) : `${input.order_total_minor_units} minor units (currency not available in this snapshot)`} | Channel: ${input.channel}`,
    ""
  ];

  // 1. Earning eligibility checks
  let channelPasses: boolean | undefined;
  if (eligibleChannels === undefined) {
    lines.push("Channel check: not available in this snapshot.");
  } else {
    channelPasses = eligibleChannels.includes(input.channel);
    lines.push(
      channelPasses
        ? `Channel check: PASS (${input.channel} is eligible; allowed: ${eligibleChannels.join(", ")}).`
        : `Channel check: FAIL (${input.channel} is not in eligible channels: ${eligibleChannels.join(", ")}).`
    );
  }

  let minSpendPasses: boolean | undefined;
  if (minSpendMinor === undefined) {
    lines.push("Minimum spend check: not available in this snapshot.");
  } else {
    minSpendPasses = input.order_total_minor_units >= minSpendMinor;
    const orderDisplay = minSpendCurrency ? formatMoney(input.order_total_minor_units, minSpendCurrency) : `${input.order_total_minor_units} minor units`;
    const minDisplay = minSpendCurrency ? formatMoney(minSpendMinor, minSpendCurrency) : `${minSpendMinor} minor units`;
    lines.push(
      minSpendPasses
        ? `Minimum spend check: PASS (${orderDisplay} meets minimum ${minDisplay}).`
        : `Minimum spend check: FAIL (${orderDisplay} is below minimum eligible spend of ${minDisplay}).`
    );
  }

  if (channelPasses === false || minSpendPasses === false) {
    lines.push(`Estimated accrual: 0 ${earning.rate.unit} (order did not pass earning eligibility checks).`);
  } else if (channelPasses === undefined || minSpendPasses === undefined) {
    lines.push("Estimated accrual: not available in this snapshot (missing channel or minimum spend rules).");
  } else {
    const rules = snapshot.program.account_earning && snapshot.program.account_earning.length > 0
      ? snapshot.program.account_earning
      : earning.rate.amount !== undefined
        ? [{
            unit: earning.rate.unit,
            mode: (earning.rate.unit === "visits" || earning.rate.unit === "stamps" ? "per_order" : "spend") as "spend" | "per_order",
            amount: earning.rate.amount,
            spend: earning.rate.spend
          }]
        : [];
    if (rules.length === 0) {
      lines.push("Estimated accrual: not available in this snapshot (missing earning rate details).");
    } else {
      const estimates = rules.map((rule) => {
        const estimated = estimateUnitAmount(rule.unit, input.order_total_minor_units, rule.amount, rule.spend?.amount, rule.mode);
        return estimated === undefined ? `${rule.unit} (rate details missing)` : amountOf(estimated, rule.unit);
      });
      lines.push(`Estimated accrual: ${estimates.join(", ")} (before any line-item exclusions or tier/membership multipliers).`);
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
  if (hasExclusions) {
    lines.push("Note: Program defines line-item exclusions, which cannot be checked without order line items.");
  }

  // 2. Optional guest lookup
  let selectedMember: OrderMember | undefined;
  const membersById = new Map(snapshot.members.map((entry) => [entry.member.member_id, entry]));
  const profilesById = new Map(snapshot.customer_data.profiles.map((profile) => [profile.member_id, profile]));
  const rewardNames = new Map(snapshot.program.rewards.map(({ reward_id, name }) => [reward_id, name]));
  const activeReservations = [];
  const unusedIssued = [];
  const unusedByRewardId = new Map<string, number>();

  lines.push("");
  if (input.guest !== undefined) {
    const resolved = resolveMember(snapshot, input.guest, options);
    if (!resolved.member) {
      lines.push(resolved.message ?? "No guest matches.");
      return lines.join("\n");
    }
    selectedMember = resolved.member;
    const memberId = selectedMember.member.member_id;
    const balanceMap = balancesByUnit(selectedMember);
    const balanceSummary = [...balanceMap.entries()]
      .map(([unit, b]) => b.reserved > 0
        ? `${amountOf(b.available, unit)} available (${amountOf(b.reserved, unit)} reserved)`
        : `${amountOf(b.available, unit)} available`)
      .join(", ");

    for (const reservation of snapshot.reservations) {
      if (reservation.member_id === memberId && reservation.status === "reserved" && Date.parse(reservation.expires_at) > now) {
        activeReservations.push(reservation);
      }
    }
    for (const issued of snapshot.issued_rewards) {
      if (issued.member_id === memberId && issued.status === "issued" && (!issued.expires_at || Date.parse(issued.expires_at) > now)) {
        unusedIssued.push(issued);
        unusedByRewardId.set(issued.reward_id, (unusedByRewardId.get(issued.reward_id) ?? 0) + 1);
      }
    }

    lines.push(
      `Guest: ${guestLabel(memberId, membersById, profilesById, options.refs)} | Account status: ${inert(selectedMember.member.status)}`,
      `Balances: ${balanceSummary}`,
      activeReservations.length > 0
        ? `Active reservations: ${activeReservations.length} (${activeReservations.map((r) => `${amountOf(r.cost.amount, r.cost.unit)} for ${rewardNames.get(r.reward_id) ?? inert(r.reward_id)}`).join("; ")})`
        : "Active reservations: 0",
      unusedIssued.length > 0
        ? `Unused issued rewards: ${unusedIssued.length} (${unusedIssued.map((r) => rewardNames.get(r.reward_id) ?? inert(r.reward_id)).join(", ")})`
        : "Unused issued rewards: 0"
    );
  } else {
    lines.push("Guest: not provided (account status, balance, reservations, and issued-reward checks were skipped).");
  }

  // 3. Filter rewards
  let rewards = snapshot.program.rewards;
  if (input.reward_name !== undefined && plainText(input.reward_name)) {
    const query = plainText(input.reward_name).toLowerCase();
    const exact = rewards.filter((reward) => reward.name.toLowerCase() === query || reward.reward_id.toLowerCase() === query);
    const partial = rewards.filter((reward) => reward.name.toLowerCase().includes(query) || reward.reward_id.toLowerCase().includes(query));
    rewards = exact.length > 0 ? exact : partial;
    if (rewards.length === 0) {
      const available = snapshot.program.rewards.map((reward) => reward.name).join(", ") || "none";
      lines.push("", `No reward matches "${inert(input.reward_name)}". Available rewards: ${available}.`);
      return lines.join("\n");
    }
  }

  // 4. Evaluate each reward (note: in OpenRegulars, channel and min spend apply to earning, not redeeming)
  lines.push(
    "",
    "Note: Eligible channels and minimum spend govern earning; reward redemption checks account status, availability window, membership requirement, and balance (unless covered by an unused issued reward).",
    `Rewards (${rewards.length}):`
  );

  if (rewards.length === 0) {
    lines.push("- No rewards configured in this program.");
    return lines.join("\n");
  }

  const memberBalances = selectedMember ? balancesByUnit(selectedMember) : undefined;
  const activeMembership = (() => {
    const membership = selectedMember?.member.attributes?.membership;
    if (!membership || membership.status !== "active" || !membership.plan_id || !membership.valid_until) return undefined;
    if (Date.parse(membership.valid_until) <= now) return undefined;
    if (!membershipPolicy) return { planId: membership.plan_id, verified: false };
    const matched = membershipPolicy.plans.find((plan) => plan.plan_id === membership.plan_id);
    return matched ? { planId: matched.plan_id, verified: true } : undefined;
  })();

  for (const reward of rewards) {
    const failures: string[] = [];
    const notes: string[] = [];

    if (selectedMember && selectedMember.member.status !== "active") {
      failures.push(`account_${selectedMember.member.status} (account must be active to redeem)`);
    }

    if (reward.available_from && now < Date.parse(reward.available_from)) {
      failures.push(`not_yet_available (starts ${reward.available_from})`);
    }
    if (reward.available_until && now > Date.parse(reward.available_until)) {
      failures.push(`no_longer_available (ended ${reward.available_until})`);
    }

    const issuedCount = unusedByRewardId.get(reward.reward_id) ?? 0;
    const hasIssuedReward = issuedCount > 0;
    if (hasIssuedReward) {
      notes.push(`guest holds ${count(issuedCount, "unused issued reward", "unused issued rewards")} (bypasses balance and membership checks when reserved)`);
    }

    const requiredPlans = reward.metadata?.membership_plan_ids;
    if (selectedMember && Array.isArray(requiredPlans) && requiredPlans.length > 0 && !hasIssuedReward) {
      if (!membershipPolicy) {
        notes.push("membership policy not available in this snapshot");
      } else if (!activeMembership || !activeMembership.verified || !requiredPlans.includes(activeMembership.planId)) {
        failures.push(`membership_required (requires active plan: ${requiredPlans.map(inert).join(" or ")})`);
      }
    } else if (!selectedMember && Array.isArray(requiredPlans) && requiredPlans.length > 0) {
      notes.push(`requires active membership plan: ${requiredPlans.map(inert).join(" or ")}`);
    }

    if (selectedMember && memberBalances) {
      const balance = memberBalances.get(reward.cost.unit)?.available ?? 0;
      if (hasIssuedReward) {
        notes.push(`cost ${amountOf(reward.cost.amount, reward.cost.unit)}, balance ${amountOf(balance, reward.cost.unit)}`);
      } else if (balance < reward.cost.amount) {
        const shortfall = reward.cost.amount - balance;
        failures.push(`insufficient_balance (has ${amountOf(balance, reward.cost.unit)}, needs ${amountOf(reward.cost.amount, reward.cost.unit)}, short by ${amountOf(shortfall, reward.cost.unit)})`);
      } else {
        notes.push(`balance ${amountOf(balance, reward.cost.unit)} covers cost ${amountOf(reward.cost.amount, reward.cost.unit)}`);
      }
    } else {
      notes.push(`cost ${amountOf(reward.cost.amount, reward.cost.unit)}`);
    }

    const status = failures.length === 0 ? "PASS" : "FAIL";
    const suffix = [...failures, ...notes].join("; ");
    lines.push(`- ${reward.name}: ${status}${suffix ? ` (${suffix})` : ""}`);
  }

  return lines.join("\n");
}

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });

/** Read-only order ledger and checkout/reward eligibility debugger tools. */
export function registerOrderTools(
  server: McpServer,
  options: OrderToolOptions,
  orders: () => Promise<OrderSnapshot>
): void {
  server.registerTool(
    "lip_order_ledger",
    {
      description:
        "Inspect all ledger entries and redemption reservations for one order_id, including linked related_entry_id adjustments and reversals. Read-only. Returns operation, amount, timestamp, reversal/adjustment status, net delta, and guest first name with session reference only (never raw guest ID, email, phone, or birth date).",
      inputSchema: z.object({
        order_id: z.string().min(1).max(200).describe("Order ID to inspect in the ledger")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ order_id }) => text(orderLedger(await orders(), order_id, options))
  );

  server.registerTool(
    "lip_explain_order",
    {
      description:
        "Explain why a candidate order earns points or why each reward passes or fails against the live program rules (channel, minimum spend, availability window, membership requirement, and optional guest balance/reservations/issued rewards). Read-only. Never mutates state.",
      inputSchema: z.object({
        order_total_minor_units: z.number().int().min(0).describe("Order total in minor units (for example, 1200 = $12.00 USD)"),
        channel: z.enum(ORDER_CHANNELS).describe("Order channel, for example counter, web, mobile, pickup, delivery, or third_party"),
        guest: z.string().max(200).optional().describe("Optional guest session reference or first name to check balance, reservations, and issued rewards"),
        reward_name: z.string().max(200).optional().describe("Optional reward name or reward ID to explain")
      }),
      annotations: { readOnlyHint: true }
    },
    async (input) => text(explainOrder(await orders(), input, options))
  );
}
