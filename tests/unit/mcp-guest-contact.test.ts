import { describe, expect, it } from "vitest";
import { summarizeGuests } from "../../packages/mcp/src/guest-rules.js";
import { parseGuestSnapshot } from "../../packages/mcp/src/guest-snapshot.js";
import { guestRefs } from "../../packages/mcp/src/guest-text.js";
import { oneGuest } from "../../packages/mcp/src/guest-tools.js";

interface Seed {
  id: string;
  name: string;
  email: string;
  phone?: string;
  marketing?: boolean;
}

const seeds: Seed[] = [
  { id: "sam", name: "Sam Rivera", email: "Family@example.test", phone: "+1 555 010 0140", marketing: true },
  { id: "jo", name: "Jo Rivera", email: "family@example.test", marketing: false },
  { id: "kim", name: "Kim Osei", email: "kim@example.test", phone: "+1 (555) 010-0141", marketing: true },
  { id: "lee", name: "Lee Osei", email: "lee@example.test", phone: "15550100141", marketing: false },
  { id: "ana", name: "Ana Lopez", email: "ana@example.test", phone: "+1 555 010 0142", marketing: true },
  { id: "ben", name: "Ben Hartwell", email: "ben@example.test", phone: "+1 555 010 0143" }
];

const refs = guestRefs(Buffer.alloc(32, 3));
const summaryWith = (keepContactDetails: boolean) => summarizeGuests(parseGuestSnapshot({
  generated_at: "2026-12-26T18:00:00.000Z",
  program: { name: "Corner Rewards", earning: { rate: { unit: "stamps" } }, rewards: [] },
  members: seeds.map(({ id, name }) => ({
    member: { member_id: id, status: "active", joined_at: "2026-10-01T16:00:00.000Z", attributes: { name } },
    balance: { unit: "stamps", available: 0 }
  })),
  ledger: [],
  issued_rewards: [],
  customer_data: {
    profiles: seeds.map(({ id, name, email, phone, marketing }) => ({
      member_id: id, display_name: name, email, ...(phone ? { phone } : {}),
      consent: { marketing: marketing ?? false, source: marketing === undefined ? "not_asked" : "signup" }
    }))
  }
}, keepContactDetails));
const ask = (query: string, shareContactDetails: boolean) =>
  oneGuest(summaryWith(shareContactDetails), query, { shareContactDetails, refs });

describe("contact details the owner turned on", () => {
  it("are given for a guest who agreed, when nobody at the same address or number said no", () => {
    const ana = ask(refs.refFor("ana"), true);
    expect(ana).toContain("Email: <guest_text>ana@example.test</guest_text>");
    expect(ana).toContain("Phone: <guest_text>+1 555 010 0142</guest_text>");
  });

  it("are held back when another guest at the same email address said no", () => {
    const sam = ask(refs.refFor("sam"), true);
    expect(sam).toContain("Marketing messages: yes.");
    expect(sam).toContain("Contact details: held back. Another guest with the same email address or phone number said no to marketing messages.");
    for (const held of ["example.test", "555 010", "Rivera"]) expect(sam).not.toContain(held);
  });

  it("are held back when another guest at the same phone number said no, however it was typed", () => {
    const kim = ask(refs.refFor("kim"), true);
    expect(kim).toContain("Contact details: held back. Another guest");
    for (const held of ["example.test", "555", "Osei"]) expect(kim).not.toContain(held);
  });
});

describe("looking a guest up", () => {
  it("goes by first name only, so a last name cannot be tested", () => {
    for (const shared of [false, true]) {
      expect(ask("ana", shared)).toContain(`(reference ${refs.refFor("ana")})`);
      expect(ask(" Ana Lopez ", shared)).toContain(`(reference ${refs.refFor("ana")})`);
      expect(ask("Ana Somebody", shared)).toContain(`(reference ${refs.refFor("ana")})`);
      for (const probe of ["Lopez", "lop", "Rivera", "Osei", "Hartwell", "\u200b", "\ufe0f \u034f"]) {
        expect(ask(probe, shared)).toContain("No guest matches");
      }
    }
  });

  it("goes by email address or phone number only for a guest whose contact details may be given", () => {
    expect(ask("ANA@example.test", true)).toContain(`(reference ${refs.refFor("ana")})`);
    expect(ask("1 555 010 0142", true)).toContain(`(reference ${refs.refFor("ana")})`);
    for (const held of ["family@example.test", "lee@example.test", "ben@example.test", "+1 555 010 0141", "+1 555 010 0143"]) {
      expect(ask(held, true)).toContain("No guest matches");
    }
    for (const off of ["ana@example.test", "+1 555 010 0142"]) expect(ask(off, false)).toContain("No guest matches");
  });
});
