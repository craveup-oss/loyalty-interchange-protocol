import { describe, expect, it } from "vitest";
import { summarizeGuests } from "../../packages/mcp/src/guest-rules.js";
import { parseGuestSnapshot } from "../../packages/mcp/src/guest-snapshot.js";

const answer = {
  generated_at: "2026-12-26T18:00:00.000Z",
  program: {
    name: "Corner Rewards",
    earning: { rate: { unit: "stamps", amount: 1 } },
    rewards: [{ reward_id: "roll", name: "Free half roll", cost: { amount: 8, unit: "stamps" }, funding: [] }]
  },
  members: [{
    member: {
      member_id: "ana", status: "active", joined_at: "2026-10-01T09:00:00-07:00",
      attributes: { name: "Ana Lopez", email: "ana@example.test", phone: "+1 555 010 0199", favorite_location: "West Market", marketing_consent: true }
    },
    balance: { unit: "stamps", available: 7, amount: 7, account_id: "stamps:ana" }
  }],
  ledger: [{ entry_id: "e1", member_id: "ana", operation: "accrual", amount: 1, unit: "stamps", occurred_at: "2026-12-24T12:00:00.000Z", location_id: "main-street" }],
  issued_rewards: [],
  customer_data: {
    profiles: [{
      member_id: "ana", display_name: "Ana Lopez", email: "ana@example.test", phone: "+1 555 010 0199", birth_date: "1990-04-12",
      attributes: { note: "prefers oat milk" }, consent: { marketing: true, source: "signup", updated_at: "2026-10-01T16:00:00.000Z" }
    }],
    events: [{ event_id: "ev1", member_id: "ana", type: "order.completed" }]
  },
  access_control: { api_keys: [{ key_id: "key_1", prefix: "lip_sk_abc" }], users: [{ email: "staff@example.test" }] },
  webhooks: { subscriptions: [{ url: "https://hooks.example.test/in" }] }
};

describe("reading the server's answer for the guest tools", () => {
  it("keeps only what the tools read, and no contact details unless they are turned on", () => {
    const kept = JSON.stringify(parseGuestSnapshot(answer, false));
    for (const dropped of ["example.test", "555 010", "1990-04-12", "oat milk", "West Market", "key_1", "lip_sk_abc", "order.completed", "main-street"]) {
      expect(kept).not.toContain(dropped);
    }
    const guest = summarizeGuests(parseGuestSnapshot(answer, false)).guests[0]!;
    expect(guest).toMatchObject({ name: "Ana Lopez", marketingConsent: true, attention: { kind: "one-away" } });
    expect(guest.email).toBeUndefined();
  });

  it("keeps email, phone and birth date when the owner turned them on, and still nothing else", () => {
    const kept = JSON.stringify(parseGuestSnapshot(answer, true));
    expect(summarizeGuests(parseGuestSnapshot(answer, true)).guests[0]).toMatchObject({
      email: "ana@example.test", phone: "+1 555 010 0199", birthDate: "1990-04-12"
    });
    for (const dropped of ["oat milk", "West Market", "staff@example.test", "lip_sk_abc", "hooks.example.test"]) {
      expect(kept).not.toContain(dropped);
    }
  });

  it.each([
    ["nothing", undefined],
    ["a page that is not OpenRegulars", { error: "Not Found" }],
    ["a visit without a readable time", { ...answer, ledger: [{ ...answer.ledger[0], occurred_at: "yesterday" }] }],
    ["a snapshot without a time", { ...answer, generated_at: "" }]
  ])("stops with a plain message on %s", (_what, raw) => {
    expect(() => parseGuestSnapshot(raw, false)).toThrow(/did not answer in a way the guest tools understand/);
  });
});
