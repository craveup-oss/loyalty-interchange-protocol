import {
  IssuedRewardIssueRequestSchema,
  IssuedRewardSchema,
  LoyaltyEventSchema,
  validate
} from "@loyalty-interchange/protocol";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { summarizeGuests, type GuestFacts, type GuestSnapshot } from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, firstNameOf, guestText, inert, isGuestRef, type GuestRefs } from "./guest-text.js";
import { addressesIn, digitsOf, plainText } from "./plain-text.js";

const DAY = 86_400_000;
const DEFAULT_TTL_DAYS = 30;
const MATCHES_SHOWN = 25;
const NOTE_KEYS = ["gift_reason", "gift_note", "note", "reason"] as const;
const WHERE_RESULTS_GO = "Results go to the AI app you use and to whoever runs it.";

export interface GiftToolOptions {
  shareContactDetails: boolean;
  refs: GuestRefs;
}

type EffectiveStatus = "active" | "reserved" | "redeemed" | "expired" | "cancelled" | "other";

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });
const count = (amount: number, one: string, many: string) =>
  `${new Intl.NumberFormat("en-US").format(amount)} ${amount === 1 ? one : many}`;

function dateOf(value: string | Date): string {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(parsed)) return "unknown date";
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(parsed));
}

function nameOf({ name }: GuestFacts): string {
  const first = firstNameOf(name);
  return first ? guestText(first) : "No name on record";
}

const labelOf = (guest: GuestFacts, { refs }: GiftToolOptions) =>
  `${nameOf(guest)} (reference ${refs.refFor(guest.memberId)})`;

/** The same last ten digits, so a US number is found with or without its country code. Shorter numbers must match in full. */
const sameNumber = (left: string, right: string) => left !== "" && left.slice(-10) === right.slice(-10);
const isOneAddress = (email: string) => email.split("@").length === 2 && addressesIn(email)[0] === email.toLowerCase();

function heldBack(guest: GuestFacts): boolean {
  return guest.status === "closed" || guest.marketingConsent !== true || guest.refused !== undefined;
}

function resolveGuest(
  guests: GuestFacts[],
  query: string,
  options: GiftToolOptions
): { kind: "one"; guest: GuestFacts; caution: string[] } | { kind: "text"; body: string } {
  const wanted = plainText(query).toLowerCase();
  const none = "No guest matches that reference or first name. For guests worth a look, call lip_guests_worth_a_look.";
  if (!wanted) return { kind: "text", body: none };
  const byReference = isGuestRef(wanted);
  const firstName = firstNameOf(wanted) ?? "";
  const nameIn = ({ name }: GuestFacts) => firstNameOf(name)?.toLowerCase() ?? "";
  const partial = byReference || firstName === "" ? [] : guests.filter((guest) => nameIn(guest).includes(firstName));
  const exact = partial.filter((guest) => nameIn(guest) === firstName);
  const named = new Set(exact.length > 0 ? exact : partial);
  const byContact = (guest: GuestFacts) => options.shareContactDetails && !heldBack(guest)
    && ((isOneAddress(wanted) && wanted === plainText(guest.email).toLowerCase())
      || sameNumber(digitsOf(wanted), digitsOf(guest.phone)));
  const found = guests.filter((guest) => byReference
    ? options.refs.refFor(guest.memberId) === wanted
    : named.has(guest) || byContact(guest));
  if (byReference && found.length === 0) {
    return {
      kind: "text",
      body: "That guest reference is not from this session. References are made new each time the assistant connects. Ask for the list again with lip_guests_worth_a_look, or look the guest up by name."
    };
  }
  if (found.length === 0) return { kind: "text", body: none };
  const caution = named.size > 0 && /[\s,]/.test(wanted)
    ? ["Matched by first name only. The last name was not checked, so make sure this is the right guest."]
    : [];
  if (found.length === 1) return { kind: "one", guest: found[0]!, caution };
  return {
    kind: "text",
    body: [
      `${GUEST_TEXT_NOTICE}\n`,
      ...caution,
      `${found.length} guests match. Which one?`,
      ...found.slice(0, MATCHES_SHOWN).map((guest) =>
        `- ${labelOf(guest, options)}, ${count(guest.visits.length, "visit", "visits")}${guest.lastVisitAt ? `, last visit ${dateOf(guest.lastVisitAt)}` : ""}`),
      ...(found.length > MATCHES_SHOWN ? [`and ${found.length - MATCHES_SHOWN} more.`] : []),
      "Call lip_list_issued_rewards again with one reference."
    ].join("\n")
  };
}

function effectiveStatusOf(
  reward: GuestSnapshot["issued_rewards"][number],
  reservedIds: Set<string>,
  nowMs: number
): EffectiveStatus {
  if (reward.status === "issued") {
    if (reward.expires_at && Date.parse(reward.expires_at) <= nowMs) return "expired";
    if (reward.issued_reward_id && reservedIds.has(reward.issued_reward_id)) return "reserved";
    return "active";
  }
  if (reward.status === "redeemed" || reward.status === "expired" || reward.status === "cancelled") {
    return reward.status;
  }
  return "other";
}

function isActiveStatus(status: EffectiveStatus): boolean {
  return status === "active" || status === "reserved";
}

function formatIssuedReward(
  reward: GuestSnapshot["issued_rewards"][number],
  status: EffectiveStatus,
  rewardNames: Map<string, string>
): string {
  const title = rewardNames.get(reward.reward_id) ?? "Reward";
  const statusLabel = status === "other" ? inert(reward.status) : status;
  const details: string[] = [];
  if (reward.issued_at) details.push(`issued ${dateOf(reward.issued_at)}`);
  if (reward.expires_at) details.push(`${status === "expired" ? "expired" : "expires"} ${dateOf(reward.expires_at)}`);
  if (reward.redeemed_at) details.push(`redeemed ${dateOf(reward.redeemed_at)}`);
  if (reward.cancelled_at) details.push(`cancelled ${dateOf(reward.cancelled_at)}`);
  if (reward.artifact) details.push(`artifact: ${reward.artifact.type} (value hidden)`);
  if (reward.cancellation_reason) details.push(`cancellation reason: ${guestText(reward.cancellation_reason)}`);
  for (const key of NOTE_KEYS) {
    const value = reward.metadata?.[key];
    if (value) details.push(`${key}: ${guestText(value)}`);
  }
  return `- [${statusLabel}] ${title} (reward_id: ${inert(reward.reward_id)})${details.length > 0 ? ` — ${details.join("; ")}` : ""}`;
}

export function listIssuedRewards(
  snapshot: GuestSnapshot,
  query: string,
  options: GiftToolOptions,
  includeInactive = false
): string {
  const summary = summarizeGuests(snapshot);
  const resolved = resolveGuest(summary.guests, query, options);
  if (resolved.kind === "text") return resolved.body;

  const { guest, caution } = resolved;
  const nowMs = summary.at.getTime();
  const rewardNames = new Map(snapshot.program.rewards.map(({ reward_id, name }) => [reward_id, name]));
  const reservedIds = new Set(
    (snapshot.reservations ?? [])
      .filter((reservation) => reservation.status === "reserved" && reservation.issued_reward_id)
      .map((reservation) => reservation.issued_reward_id!)
  );

  const allRewards = snapshot.issued_rewards
    .filter((reward) => reward.member_id === guest.memberId)
    .map((reward) => ({ reward, status: effectiveStatusOf(reward, reservedIds, nowMs) }));
  const inactiveCount = allRewards.filter(({ status }) => !isActiveStatus(status)).length;
  const shown = includeInactive ? allRewards : allRewards.filter(({ status }) => isActiveStatus(status));

  const header = [
    `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, read-only snapshot.\n`,
    ...caution,
    `Guest: ${labelOf(guest, options)}`,
    `Account: ${inert(guest.status)}.`
  ];

  if (shown.length === 0) {
    const emptyLine = includeInactive
      ? "No issued rewards on record for this guest."
      : `No active or reserved issued rewards.${inactiveCount > 0 ? ` ${count(inactiveCount, "inactive reward is", "inactive rewards are")} hidden; call again with include_inactive: true.` : ""}`;
    return [
      ...header,
      emptyLine,
      "Read-only: no rewards were issued, modified, or cancelled. Raw reward IDs and coupon/QR codes are omitted here."
    ].join("\n");
  }

  const lines = shown.map(({ reward, status }) => formatIssuedReward(reward, status, rewardNames));
  const summaryCounts = {
    active: allRewards.filter(({ status }) => status === "active").length,
    reserved: allRewards.filter(({ status }) => status === "reserved").length,
    redeemed: allRewards.filter(({ status }) => status === "redeemed").length,
    expired: allRewards.filter(({ status }) => status === "expired").length,
    cancelled: allRewards.filter(({ status }) => status === "cancelled").length
  };

  return [
    ...header,
    `Issued rewards: ${summaryCounts.active} active, ${summaryCounts.reserved} reserved, ${summaryCounts.redeemed} redeemed, ${summaryCounts.expired} expired, ${summaryCounts.cancelled} cancelled.`,
    ...lines,
    ...(!includeInactive && inactiveCount > 0
      ? [`${count(inactiveCount, "inactive reward", "inactive rewards")} hidden (redeemed, expired, or cancelled). Call again with include_inactive: true to view.`]
      : []),
    "Read-only: no rewards were issued, modified, or cancelled. Raw reward IDs and coupon/QR codes are omitted here."
  ].join("\n");
}

function formatIssues(issues: Array<{ path: string; message: string; keyword: string }>): string {
  return issues.map((issue) => `${issue.path} ${issue.message} (${issue.keyword})`).join("; ");
}

export interface GiftPreviewInput {
  reward_id: string;
  guest_ref_or_placeholder?: string | undefined;
  note?: string | undefined;
  ttl_days?: number | undefined;
}

export function previewGiftPayload(input: GiftPreviewInput, now = new Date()): string {
  const ttlDays = input.ttl_days ?? DEFAULT_TTL_DAYS;
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlDays * DAY).toISOString();
  const rewardId = input.reward_id;
  const memberId = input.guest_ref_or_placeholder ? plainText(input.guest_ref_or_placeholder) : "guest-example-001";

  const requestBody = {
    context: {
      protocol_version: "1.0" as const,
      profile: "foodservice/1.0" as const,
      request_id: "req-preview-gift-001",
      idempotency_key: "gift-preview-idempotency-001",
      occurred_at: issuedAt,
      source: { system: "preview-only" }
    },
    issued_reward_id: "ir-preview-gift-001",
    member_id: memberId,
    program_id: "program-placeholder",
    reward_id: rewardId,
    expires_at: expiresAt
  };

  const issuedReward = {
    issued_reward_id: requestBody.issued_reward_id,
    member_id: requestBody.member_id,
    program_id: requestBody.program_id,
    reward_id: requestBody.reward_id,
    status: "issued" as const,
    issued_at: issuedAt,
    expires_at: expiresAt
  };

  const webhookEvent = {
    specversion: "1.0" as const,
    id: `evt-issued-${issuedReward.issued_reward_id}`,
    source: "https://example.invalid/openregulars",
    type: "org.loyalty-interchange.issued-reward.issued.v1" as const,
    subject: issuedReward.member_id,
    time: issuedAt,
    datacontenttype: "application/json" as const,
    lipversion: "1.0" as const,
    data: { issued_reward: issuedReward }
  };

  const requestCheck = validate(IssuedRewardIssueRequestSchema, requestBody);
  const rewardCheck = validate(IssuedRewardSchema, issuedReward);
  const eventCheck = validate(LoyaltyEventSchema, webhookEvent);

  const noteLines: string[] = [];
  if (input.note !== undefined) {
    const flatOriginal = plainText(input.note).replace(/\p{Pd}/gu, "-").replace(/</g, "‹").replace(/>/g, "›");
    const sanitized = inert(input.note);
    const wasTruncated = [...flatOriginal].length > [...sanitized.replace(/…$/, "")].length && sanitized.endsWith("…");
    const withNote = validate(IssuedRewardIssueRequestSchema, { ...requestBody, note: sanitized });
    const withMetadata = validate(IssuedRewardIssueRequestSchema, { ...requestBody, metadata: { gift_reason: sanitized } });

    noteLines.push(
      "",
      "## Personalized gift note check",
      `Sanitized preview note${wasTruncated ? " (truncated to 80 characters)" : ""}: ${guestText(input.note)}`,
      "Schema finding: IssuedRewardIssueRequest, IssuedReward, and the org.loyalty-interchange.issued-reward.issued.v1 CloudEvent do NOT carry note, gift_reason, or metadata fields (all enforce additionalProperties: false).",
      `- With top-level "note": ${withNote.ok ? "[pass]" : `[fail] ${formatIssues(withNote.issues)}`}`,
      `- With "metadata.gift_reason": ${withMetadata.ok ? "[pass]" : `[fail] ${formatIssues(withMetadata.issues)}`}`,
      "Implication: downstream apps and webhook consumers will NOT receive a manager's personalized gift note on IssuedReward payloads today. Store the note in your own app/POS/messaging layer keyed by issued_reward_id — or, for balance gifts (points/stamps/visits/credits, not issued coupons), ManualAdjustmentRequest supports classification: \"gift\" with reason (1-255 chars)."
    );
  }

  return [
    `${GUEST_TEXT_NOTICE}\n`,
    "PREVIEW ONLY — nothing was issued, saved, queued, or sent. No API call was made.",
    "",
    "## Schema validation",
    `- IssuedRewardIssueRequest: ${requestCheck.ok ? "[pass] valid" : `[fail] ${formatIssues(requestCheck.issues)}`}`,
    `- IssuedReward: ${rewardCheck.ok ? "[pass] valid" : `[fail] ${formatIssues(rewardCheck.issues)}`}`,
    `- LoyaltyEvent (issued-reward.issued.v1): ${eventCheck.ok ? "[pass] valid" : `[fail] ${formatIssues(eventCheck.issues)}`}`,
    ...noteLines,
    "",
    "## POST /lip/v1/issued-rewards/issue (example request body)",
    "```json",
    JSON.stringify(requestBody, null, 2),
    "```",
    "",
    "## Webhook CloudEvent (org.loyalty-interchange.issued-reward.issued.v1)",
    "```json",
    JSON.stringify(webhookEvent, null, 2),
    "```",
    "",
    "Reminder: PREVIEW ONLY — nothing was issued, saved, queued, or sent."
  ].join("\n");
}

/** Read-only issued-rewards wallet and gift payload preview tools. */
export function registerGiftTools(
  server: McpServer,
  options: GiftToolOptions,
  loadSnapshot: () => Promise<GuestSnapshot>
): void {
  server.registerTool(
    "lip_list_issued_rewards",
    {
      description: `Inspect one guest's issued coupons/rewards wallet (active, reserved, redeemed, expired, cancelled). Read-only; never leaks raw member IDs, issued reward IDs, coupon/QR values, or contact details when unshared. Resolves by session reference or first name just like lip_guest. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({
        guest: z.string().max(200).describe("A reference from lip_guests_worth_a_look or lip_guest, or a first name"),
        include_inactive: z.boolean().optional()
          .describe("Include redeemed, expired, and cancelled rewards (defaults to false)")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ guest, include_inactive: includeInactive }) =>
      text(listIssuedRewards(await loadSnapshot(), guest, options, includeInactive ?? false))
  );

  server.registerTool(
    "lip_preview_gift_payload",
    {
      description: "Build and validate an example POST /lip/v1/issued-rewards/issue request body and issued-reward.issued.v1 webhook CloudEvent against the real OpenRegulars protocol schemas, and report truthfully whether a manager's personalized gift note is carried end-to-end. Read-only preview: saves nothing, issues nothing, sends nothing.",
      inputSchema: z.object({
        reward_id: z.string().min(1).max(128).describe("Reward ID from the program catalog (e.g. free-coffee)"),
        guest_ref_or_placeholder: z.string().max(128).optional()
          .describe("Optional session guest reference or placeholder member_id for the example payload"),
        note: z.string().max(500).optional()
          .describe("Optional personalized manager gift note to test against the protocol schema"),
        ttl_days: z.number().int().min(1).max(365).optional()
          .describe(`Optional expiration window in days from now (defaults to ${DEFAULT_TTL_DAYS})`)
      }),
      annotations: { readOnlyHint: true }
    },
    async (input) => text(previewGiftPayload(input))
  );
}
