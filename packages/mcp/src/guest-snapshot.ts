import { z } from "zod";
import { identitySignals, refusedContacts, type GuestSnapshot } from "./guest-rules.js";
import { inert } from "./guest-text.js";

// Only what the guest tools read is named here. zod drops every other field,
// so staff accounts, API keys, webhook addresses and guest notes in the Admin
// snapshot never reach a tool.
// Day counts and dates are worked out from these, so a time nobody can read stops here.
const time = z.string().refine((value) => Number.isFinite(Date.parse(value)));
// Distinguish absent (undefined) from malformed ("invalid") without breaking guest tools or leaking raw text.
const optionalTime = z.unknown().transform((value) => {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : "invalid";
}).optional();

const snapshotSchema = z.object({
  generated_at: time,
  program: z.object({
    name: z.string(),
    earning: z.object({ rate: z.object({ unit: z.string() }) }),
    rewards: z.array(z.object({
      reward_id: z.string(),
      name: z.string().transform(inert),
      cost: z.object({ amount: z.number(), unit: z.string() }),
      available_from: optionalTime,
      available_until: optionalTime
    }))
  }),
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
        marketing_consent: z.unknown().optional()
      }).optional()
    }),
    balance: z.object({ unit: z.string(), available: z.number() }),
    balances: z.array(z.object({ unit: z.string(), available: z.number() })).optional()
  })),
  ledger: z.array(z.object({
    entry_id: z.string(),
    member_id: z.string(),
    operation: z.string(),
    amount: z.number(),
    unit: z.string().optional(),
    occurred_at: time,
    related_entry_id: z.string().optional(),
    order_id: z.string().optional()
  })),
  issued_rewards: z.array(z.object({
    issued_reward_id: z.string().optional(),
    member_id: z.string(),
    reward_id: z.string(),
    status: z.string(),
    issued_at: time.optional(),
    expires_at: time.optional(),
    redeemed_at: time.optional(),
    cancelled_at: time.optional(),
    // Free-text cancellation reasons can hold PII or survive erasure; keep only presence.
    cancellation_reason: z.string().optional(),
    // Keep only the artifact kind so secret coupon codes and QR payloads never enter a tool.
    artifact: z.object({ type: z.enum(["code", "qr_code"]) }).optional()
  }).transform(({ cancellation_reason: reason, ...rest }) => ({
    ...rest,
    ...(reason ? { has_cancellation_reason: true } : {})
  }))),
  reservations: z.array(z.object({
    member_id: z.string().optional(),
    reward_id: z.string().optional(),
    issued_reward_id: z.string().optional(),
    order_id: z.string().optional(),
    location_id: z.string().optional(),
    status: z.string(),
    created_at: time.optional(),
    expires_at: z.string().optional().transform((value) =>
      value !== undefined && Number.isFinite(Date.parse(value)) ? value : undefined
    )
  })).optional(),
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

/**
 * Checks the server's answer and keeps the least the guest tools need. Unless
 * the owner turned contact details on, email, phone and birth date are dropped
 * here, before any tool can read them. What stays is which guests share an
 * address or number with someone who said no to marketing.
 */
export function parseGuestSnapshot(raw: unknown, keepContactDetails: boolean): GuestSnapshot {
  const parsed = snapshotSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("This OpenRegulars server did not answer in a way the guest tools understand. Update OpenRegulars and the assistant connection to the same version.");
  }
  if (keepContactDetails) return parsed.data;
  return {
    ...parsed.data,
    refused_contacts: refusedContacts(parsed.data),
    identity_signals: identitySignals(parsed.data),
    members: parsed.data.members.map(({ member, balance, balances }) => ({
      member: { ...member, ...(member.attributes ? { attributes: { ...member.attributes, email: undefined, phone: undefined } } : {}) },
      balance,
      ...(balances ? { balances } : {})
    })),
    customer_data: {
      profiles: parsed.data.customer_data.profiles.map(({ member_id, display_name, consent }) => ({ member_id, display_name, consent }))
    }
  };
}
