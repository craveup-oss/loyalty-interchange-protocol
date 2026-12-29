import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { checkAccountConflicts } from "../../packages/mcp/src/conflict-tools.js";
import { summarizeGuests, type GuestSnapshot } from "../../packages/mcp/src/guest-rules.js";
import { parseGuestSnapshot } from "../../packages/mcp/src/guest-snapshot.js";
import { GUEST_TEXT_NOTICE, guestRefs } from "../../packages/mcp/src/guest-text.js";
import { buildLipMcpServer, type Workspace } from "../../packages/mcp/src/tools.js";
import { KEY, SECRETS, referenceOf, startGuestWorkspace, type GuestWorkspace } from "../guest-workspace.js";

const NOW = "2026-12-29T18:00:00.000Z";
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();

function makeRawSnapshot(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    generated_at: NOW,
    program: {
      name: "Corner Rewards",
      earning: { rate: { unit: "stamps" } },
      rewards: [
        { reward_id: "coffee", name: "Free coffee", cost: { amount: 5, unit: "stamps" } }
      ]
    },
    members: [],
    ledger: [],
    issued_rewards: [],
    customer_data: { profiles: [] },
    ...overrides
  };
}

function makeMember(
  memberId: string,
  opts: {
    name?: string;
    status?: string;
    joinedAt?: string;
    available?: number;
    unit?: string;
    email?: string;
    phone?: string;
    marketingConsent?: boolean;
    identities?: Array<{ issuer?: string }>;
  } = {}
) {
  return {
    member: {
      member_id: memberId,
      status: opts.status ?? "active",
      joined_at: opts.joinedAt ?? daysAgo(60),
      ...(opts.identities ? { identities: opts.identities } : {}),
      attributes: {
        ...(opts.name !== undefined ? { name: opts.name } : {}),
        ...(opts.email !== undefined ? { email: opts.email } : {}),
        ...(opts.phone !== undefined ? { phone: opts.phone } : {}),
        ...(opts.marketingConsent !== undefined ? { marketing_consent: opts.marketingConsent } : {})
      }
    },
    balance: { unit: opts.unit ?? "stamps", available: opts.available ?? 0 }
  };
}

function makeProfile(
  memberId: string,
  opts: {
    displayName?: string;
    email?: string;
    phone?: string;
    marketing?: boolean;
    source?: string;
  } = {}
) {
  return {
    member_id: memberId,
    ...(opts.displayName !== undefined ? { display_name: opts.displayName } : {}),
    ...(opts.email !== undefined ? { email: opts.email } : {}),
    ...(opts.phone !== undefined ? { phone: opts.phone } : {}),
    consent: { marketing: opts.marketing ?? false, source: opts.source ?? "not_asked" }
  };
}

function makeVisit(entryId: string, memberId: string, days: number, amount = 1) {
  return {
    entry_id: entryId,
    member_id: memberId,
    operation: "accrual",
    amount,
    unit: "stamps",
    occurred_at: daysAgo(days),
    order_id: `order-${entryId}`
  };
}

async function connectSnapshot(raw: unknown, opts: { shareContactDetails?: boolean; readOnly?: boolean; skipParse?: boolean } = {}) {
  const shareContactDetails = opts.shareContactDetails ?? false;
  const workspace = (): Workspace => ({
    status: async () => "Live program: Corner Rewards",
    preview: async () => "Preview",
    draft: async () => "Draft",
    listRewards: async () => "Rewards",
    addRewardDraft: async () => "Added",
    guests: async (keepContactDetails): Promise<GuestSnapshot> =>
      opts.skipParse ? raw as GuestSnapshot : parseGuestSnapshot(raw, keepContactDetails)
  });
  const server = buildLipMcpServer({
    readOnly: opts.readOnly ?? true,
    shareContactDetails,
    workspace,
    referenceKey: KEY
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "conflict-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: "lip_check_account_conflicts", arguments: args });
    return (result.content as Array<{ text: string }>)[0]!.text;
  };
  const close = () => client.close();
  return { client, call, close };
}

describe("lip_check_account_conflicts", () => {
  it("detects shared phone across Apple Private Relay and regular email without leaking PII when shareContactDetails=false", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("acct-regular", { name: "Elena Brooks", available: 6, joinedAt: daysAgo(90) }),
        makeMember("acct-relay", { name: "Elena B", available: 2, joinedAt: daysAgo(14) })
      ],
      ledger: [
        makeVisit("e1", "acct-regular", 30),
        makeVisit("e2", "acct-regular", 10),
        makeVisit("e3", "acct-relay", 2)
      ],
      issued_rewards: [
        { member_id: "acct-regular", reward_id: "coffee", status: "issued", expires_at: daysAgo(-10) },
        { member_id: "acct-regular", reward_id: "coffee", status: "redeemed" },
        { member_id: "acct-regular", reward_id: "coffee", status: "issued", expires_at: daysAgo(1) }
      ],
      customer_data: {
        profiles: [
          makeProfile("acct-regular", {
            displayName: "Elena Brooks",
            email: "elena.brooks@example.test",
            phone: "+1 (555) 234-5678",
            marketing: true,
            source: "signup"
          }),
          makeProfile("acct-relay", {
            displayName: "Elena B",
            email: "x9k2m@privaterelay.appleid.com",
            phone: "555-234-5678",
            marketing: true,
            source: "signup"
          })
        ]
      }
    });

    // Snapshot itself discards raw email, phone, and relay domain when keepContactDetails=false.
    const serialized = JSON.stringify(parseGuestSnapshot(raw, false));
    for (const leaked of ["elena.brooks@example.test", "x9k2m", "privaterelay.appleid.com", "555", "234", "5678"]) {
      expect(serialized).not.toContain(leaked);
    }

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: false });
    try {
      const output = await call();
      expect(output.startsWith(GUEST_TEXT_NOTICE)).toBe(true);
      expect(output).toContain("shared_phone");
      expect(output).toContain(referenceOf("acct-regular"));
      expect(output).toContain(referenceOf("acct-relay"));
      expect(output).toContain("apple_private_relay: true");
      expect(output).toContain("apple_private_relay: false");
      expect(output).toContain("6 stamps");
      expect(output).toContain("2 stamps");
      expect(output).toContain("Unused rewards: 1");
      expect(output).toContain("Unused rewards: 0");
      expect(output).toContain("Visits: 2");
      expect(output).toContain("Visits: 1");
      expect(output).toMatch(/no accounts are merged or modified/i);
      expect(output).toMatch(/verify ownership/i);

      // Zero raw PII leakage when shareContactDetails=false.
      for (const secret of [
        "elena.brooks@example.test",
        "x9k2m@privaterelay.appleid.com",
        "x9k2m",
        "+1 (555) 234-5678",
        "555-234-5678",
        "5552345678",
        "acct-regular",
        "acct-relay",
        "Brooks"
      ]) {
        expect(output).not.toContain(secret);
      }

      // Cannot probe by email or phone when shareContactDetails=false.
      expect(await call({ guest: "elena.brooks@example.test" })).toContain("No guest matches");
      expect(await call({ guest: "555-234-5678" })).toContain("No guest matches");

      // Can look up by ephemeral reference.
      const byRef = await call({ guest: referenceOf("acct-relay") });
      expect(byRef).toContain("shared_phone");
      expect(byRef).toContain(referenceOf("acct-regular"));
      expect(byRef).toContain(referenceOf("acct-relay"));
      expect(byRef).not.toContain("x9k2m");
    } finally {
      await close();
    }
  });

  it("allows email/phone lookup only when shareContactDetails=true and guest has not opted out", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("m1", { name: "Sam Park" }),
        makeMember("m2", { name: "Sam P" }),
        makeMember("m3", { name: "Opted Out" })
      ],
      customer_data: {
        profiles: [
          makeProfile("m1", { displayName: "Sam Park", email: "sam@example.test", phone: "+1 555 888 1234", marketing: true, source: "signup" }),
          makeProfile("m2", { displayName: "Sam P", email: "relay@privaterelay.appleid.com", phone: "5558881234", marketing: true, source: "signup" }),
          makeProfile("m3", { displayName: "Opted Out", email: "optout@example.test", phone: "5559990000", marketing: false, source: "admin" })
        ]
      }
    });

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: true });
    try {
      const byEmail = await call({ guest: "sam@example.test" });
      expect(byEmail).toContain("shared_phone");
      expect(byEmail).toContain(referenceOf("m1"));
      expect(byEmail).toContain(referenceOf("m2"));

      const byPhone = await call({ guest: "(555) 888-1234" });
      expect(byPhone).toContain(referenceOf("m1"));
      expect(byPhone).toContain(referenceOf("m2"));

      // Valid phone-extension queries match when contact sharing is on.
      for (const q of ["555-888-1234 ext. 12", "555-888-1234 x12", "tel:+1-555-888-1234;ext=12"]) {
        const byExt = await call({ guest: q });
        expect(byExt).toContain("shared_phone");
        expect(byExt).toContain(referenceOf("m1"));
      }

      // Held-back (opted-out) guest cannot be probed by email or phone.
      expect(await call({ guest: "optout@example.test" })).toContain("No guest matches");
      expect(await call({ guest: "555-999-0000" })).toContain("No guest matches");
    } finally {
      await close();
    }
  });

  it("detects shared email conflicts and propagates marketing opt-out across duplicates", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("alex-old", { name: "Alex Rivera", email: "Alex@Example.test", marketingConsent: false }),
        makeMember("alex-new", { name: "Lexi Rivera" }),
        makeMember("pat-no-email", { name: "Pat One" }),
        makeMember("pat-refused", { name: "Pat Two", marketingConsent: false })
      ],
      customer_data: {
        profiles: [
          makeProfile("alex-old", { displayName: "Alex Rivera", marketing: false, source: "admin" }),
          makeProfile("alex-new", { displayName: "Lexi Rivera", email: "alex@example.test", marketing: true, source: "signup" }),
          makeProfile("pat-no-email", { displayName: "Pat One", phone: "555-333-4444", marketing: true, source: "signup" }),
          makeProfile("pat-refused", { displayName: "Pat Two", phone: "+1 555 333 4444", email: "pat2@example.test", marketing: false, source: "admin" })
        ]
      }
    });

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: false });
    try {
      const output = await call();
      expect(output).toContain("shared_email");
      expect(output).toContain(referenceOf("alex-old"));
      expect(output).toContain(referenceOf("alex-new"));
      expect(output).toContain("Marketing messages: no");

      // Phone-only duplicate sharing a phone with an opted-out guest also becomes "no".
      expect(output).toContain("shared_phone");
      expect(output).toContain(referenceOf("pat-no-email"));
      expect(output).toContain(referenceOf("pat-refused"));
      expect(output).not.toContain("Marketing messages: yes");
      expect(output).not.toContain("alex@example.test");
      expect(output).not.toContain("pat2@example.test");
      expect(output).not.toContain("333-4444");
    } finally {
      await close();
    }
  });

  it("shows 'by email only' when a phone-shared duplicate with email has another account that opted out", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("jordan-1", { name: "Jordan A" }),
        makeMember("jordan-2", { name: "Jordan B" })
      ],
      customer_data: {
        profiles: [
          makeProfile("jordan-1", { displayName: "Jordan A", email: "j1@example.test", phone: "555-121-2121", marketing: false, source: "admin" }),
          makeProfile("jordan-2", { displayName: "Jordan B", email: "j2@privaterelay.appleid.com", phone: "+1 555 121 2121", marketing: true, source: "signup" })
        ]
      }
    });

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: false });
    try {
      const output = await call();
      expect(output).toContain("shared_phone");
      expect(output).toContain("Marketing messages: by email only");
      expect(output).toContain("apple_private_relay: true");
      expect(output).not.toContain("j2@privaterelay.appleid.com");
    } finally {
      await close();
    }
  });

  it("does not treat evil-privaterelay.appleid.com as Apple Private Relay", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("u1", { name: "Taylor A" }),
        makeMember("u2", { name: "Taylor B" })
      ],
      customer_data: {
        profiles: [
          makeProfile("u1", { displayName: "Taylor A", email: "a@evil-privaterelay.appleid.com", phone: "555-777-8888", marketing: true, source: "signup" }),
          makeProfile("u2", { displayName: "Taylor B", email: "b@example.test", phone: "555-777-8888", marketing: true, source: "signup" })
        ]
      }
    });

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: false });
    try {
      const output = await call();
      expect(output).toContain("shared_phone");
      expect(output).not.toContain("apple_private_relay: true");
    } finally {
      await close();
    }
  });

  it("clearly distinguishes same_first_name as a weak signal and separates it from strong clusters", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("maya-1", { name: "Maya Chen" }),
        makeMember("maya-2", { name: "Maya C" }),
        makeMember("maya-3", { name: "Maya Okafor" })
      ],
      customer_data: {
        profiles: [
          makeProfile("maya-1", { displayName: "Maya Chen", email: "maya1@example.test", phone: "555-000-1111", marketing: true, source: "signup" }),
          makeProfile("maya-2", { displayName: "Maya C", email: "relay@privaterelay.appleid.com", phone: "555-000-1111", marketing: true, source: "signup" }),
          makeProfile("maya-3", { displayName: "Maya Okafor", email: "maya3@example.test", phone: "555-000-9999", marketing: true, source: "signup" })
        ]
      }
    });

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: false });
    try {
      const output = await call();
      const strongIndex = output.indexOf("strong: shared_phone");
      const weakIndex = output.indexOf("Cluster 2 (weak: same_first_name");
      expect(strongIndex).toBeGreaterThan(-1);
      expect(weakIndex).toBeGreaterThan(strongIndex);
      expect(output).toContain("same_first_name");
      expect(output).toMatch(/weak: same_first_name.*not confirmed/i);
      // Maya 3 must NOT appear inside the strong shared_phone cluster section.
      const strongSection = output.slice(strongIndex, weakIndex);
      expect(strongSection).toContain(referenceOf("maya-1"));
      expect(strongSection).toContain(referenceOf("maya-2"));
      expect(strongSection).not.toContain(referenceOf("maya-3"));
    } finally {
      await close();
    }
  });

  it("excludes erased guests from conflict clusters and leaks no erased PII", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("erased-guest", {
          name: "Rosa Delgado",
          status: "closed",
          email: "rosa@example.test",
          phone: "555-444-3333",
          identities: [{ issuer: "lip-erasure" }]
        }),
        makeMember("live-guest", { name: "Robin Lee" })
      ],
      customer_data: {
        profiles: [
          makeProfile("erased-guest", {
            displayName: "Rosa Delgado",
            email: "rosa@privaterelay.appleid.com",
            phone: "555-444-3333",
            marketing: false,
            source: "admin"
          }),
          makeProfile("live-guest", {
            displayName: "Robin Lee",
            email: "robin@example.test",
            phone: "555-444-3333",
            marketing: true,
            source: "signup"
          })
        ]
      }
    });

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: false });
    try {
      const all = await call();
      expect(all).toMatch(/no candidate duplicate/i);
      expect(all).not.toContain("Rosa");
      expect(all).not.toContain("rosa@");
      expect(all).not.toContain("apple_private_relay: true");

      const erased = await call({ guest: referenceOf("erased-guest") });
      expect(erased).toContain("No name on record");
      expect(erased).toContain("closed");
      expect(erased).toContain("apple_private_relay: false");
      expect(erased).not.toContain("Rosa");
      expect(erased).not.toContain("Delgado");
      expect(erased).not.toContain("rosa@");
      expect(erased).toMatch(/no accounts are merged or modified/i);
    } finally {
      await close();
    }
  });

  it("handles the no-conflicts case cleanly with an explicit no-merge warning", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("g1", { name: "Ana Lopez" }),
        makeMember("g2", { name: "Ben Walsh" })
      ],
      customer_data: {
        profiles: [
          makeProfile("g1", { displayName: "Ana Lopez", email: "ana@example.test", phone: "555-101-0101", marketing: true, source: "signup" }),
          makeProfile("g2", { displayName: "Ben Walsh", email: "ben@example.test", phone: "555-202-0202", marketing: false, source: "signup" })
        ]
      }
    });

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: false });
    try {
      const all = await call();
      expect(all).toMatch(/no candidate duplicate/i);
      expect(all).toMatch(/no accounts are merged or modified/i);

      const one = await call({ guest: referenceOf("g1") });
      expect(one).toMatch(/no conflicting profiles/i);
      expect(one).toMatch(/no accounts are merged or modified/i);

      // Empty / whitespace-only guest behaves as omitted (full scan).
      expect(await call({ guest: "" })).toContain("No candidate duplicate account clusters found");
      expect(await call({ guest: "   " })).toContain("No candidate duplicate account clusters found");
    } finally {
      await close();
    }
  });

  it("excludes held-back guests from strong contact checks and hides apple_private_relay when shareContactDetails=true (P1)", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("consent-a", { name: "Dana Park" }),
        makeMember("unasked-b", { name: "Dana P" }),
        makeMember("closed-c", { name: "Dana Old", status: "closed" }),
        makeMember("held-relay-d", { name: "Dana Relay" })
      ],
      customer_data: {
        profiles: [
          makeProfile("consent-a", { displayName: "Dana Park", email: "dana@example.test", phone: "+1 555 222 3333", marketing: true, source: "signup" }),
          makeProfile("unasked-b", { displayName: "Dana P", phone: "555-222-3333", marketing: false, source: "not_asked" }),
          makeProfile("closed-c", { displayName: "Dana Old", email: "dana@example.test", marketing: true, source: "signup" }),
          makeProfile("held-relay-d", { displayName: "Dana Relay", email: "r@privaterelay.appleid.com", phone: "555-222-3333", marketing: false, source: "not_asked" })
        ]
      }
    });

    const omissionNote =
      "When contact sharing is on, guests who have not agreed to marketing are omitted from email/phone conflict checks to protect their contact details. Review them in Admin or turn contact sharing off to scan everyone.";

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: true });
    try {
      // Contact query for consenting guest must NOT return held-back (not asked / closed) duplicates.
      const byEmail = await call({ guest: "dana@example.test" });
      expect(byEmail).toContain(referenceOf("consent-a"));
      expect(byEmail).not.toContain(referenceOf("unasked-b"));
      expect(byEmail).not.toContain(referenceOf("closed-c"));
      expect(byEmail).not.toContain(referenceOf("held-relay-d"));
      expect(byEmail).toMatch(/no conflicting profiles/i);
      expect(byEmail).toContain(omissionNote);

      const byPhone = await call({ guest: "(555) 222-3333" });
      expect(byPhone).toContain(referenceOf("consent-a"));
      expect(byPhone).not.toContain(referenceOf("unasked-b"));
      expect(byPhone).not.toContain(referenceOf("closed-c"));
      expect(byPhone).toContain(omissionNote);

      // Mixed name+phone query cannot bypass whole-query contact matching / exclusion.
      const mixed = await call({ guest: "a 555-222-3333" });
      expect(mixed).not.toContain("shared_phone");
      expect(mixed).not.toContain("shared_email");
      expect(mixed).toContain(omissionNote);

      // Scan excludes held-back guests from strong contact-based clusters entirely.
      const scan = await call();
      expect(scan).toContain("Found 0 strong-signal cluster(s)");
      expect(scan).not.toContain("shared_phone");
      expect(scan).not.toContain("shared_email");
      expect(scan).toContain(omissionNote);

      // Held-back guest's apple_private_relay is never revealed when shareContactDetails=true.
      const heldRelay = await call({ guest: referenceOf("held-relay-d") });
      expect(heldRelay).not.toContain("apple_private_relay: true");
      expect(heldRelay).toContain("apple_private_relay: not shown");
      expect(heldRelay).toContain(omissionNote);
    } finally {
      await close();
    }
  });

  it("ignores phone extensions, short numbers, and repeated-digit placeholders in strong matching (P2)", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("ext-a", { name: "Chris A" }),
        makeMember("ext-b", { name: "Devon B" }),
        makeMember("short-a", { name: "Ellis C" }),
        makeMember("short-b", { name: "Frankie D" }),
        makeMember("zero-a", { name: "Gabe E" }),
        makeMember("zero-b", { name: "Harper F" }),
        makeMember("real-a", { name: "Indie G" }),
        makeMember("real-b", { name: "Jules H" }),
        makeMember("ext-hash", { name: "Kai I" }),
        makeMember("ext-glued", { name: "Lux J" }),
        makeMember("ext-paren", { name: "Max K" }),
        makeMember("ext-space-hash", { name: "Neo L" }),
        makeMember("ext-dash", { name: "Ora M" }),
        makeMember("ext-semi", { name: "Paz N" }),
        makeMember("ext-persian", { name: "Remy O" }),
        makeMember("ext-comma", { name: "Shea P" }),
        makeMember("ext-spaced-dash", { name: "Tate Q" }),
        makeMember("ext-extn", { name: "Uma R" }),
        makeMember("ext-bracket", { name: "Vera S" }),
        makeMember("ext-endash", { name: "Wren T" }),
        makeMember("ext-double-comma", { name: "Yael U" }),
        makeMember("fail-closed-a", { name: "Zane V" }),
        makeMember("fail-closed-b", { name: "Zora W" })
      ],
      customer_data: {
        profiles: [
          makeProfile("ext-a", { displayName: "Chris A", email: "chris@example.test", phone: "415-203-4567 ext. 89", marketing: true, source: "signup" }),
          makeProfile("ext-b", { displayName: "Devon B", email: "devon@example.test", phone: "520-345-6789", marketing: true, source: "signup" }),
          makeProfile("short-a", { displayName: "Ellis C", email: "ellis@example.test", phone: "1234", marketing: true, source: "signup" }),
          makeProfile("short-b", { displayName: "Frankie D", email: "frankie@example.test", phone: "1234", marketing: true, source: "signup" }),
          makeProfile("zero-a", { displayName: "Gabe E", email: "gabe@example.test", phone: "000-000-0000", marketing: true, source: "signup" }),
          makeProfile("zero-b", { displayName: "Harper F", email: "harper@example.test", phone: "+1 000 000 0000", marketing: true, source: "signup" }),
          makeProfile("real-a", { displayName: "Indie G", email: "indie@example.test", phone: "tel:+1-415-203-4567;ext=12", marketing: true, source: "signup" }),
          makeProfile("real-b", { displayName: "Jules H", email: "jules@example.test", phone: "(415) 203-4567 x99", marketing: true, source: "signup" }),
          makeProfile("ext-hash", { displayName: "Kai I", email: "kai@example.test", phone: "415-203-4567 #89", marketing: true, source: "signup" }),
          makeProfile("ext-glued", { displayName: "Lux J", email: "lux@example.test", phone: "4152034567ext89", marketing: true, source: "signup" }),
          makeProfile("ext-paren", { displayName: "Max K", email: "max@example.test", phone: "415-203-4567 (ext 89)", marketing: true, source: "signup" }),
          makeProfile("ext-space-hash", { displayName: "Neo L", email: "neo@example.test", phone: "415-203-4567 ext #89", marketing: true, source: "signup" }),
          makeProfile("ext-dash", { displayName: "Ora M", email: "ora@example.test", phone: "415-203-4567 ext-89", marketing: true, source: "signup" }),
          makeProfile("ext-semi", { displayName: "Paz N", email: "paz@example.test", phone: "415-203-4567 ;ext=89", marketing: true, source: "signup" }),
          makeProfile("ext-persian", { displayName: "Remy O", email: "remy@example.test", phone: "۴۱۵-۲۰۳-۴۵۶۷ ext. ۸۹", marketing: true, source: "signup" }),
          makeProfile("ext-comma", { displayName: "Shea P", email: "shea@example.test", phone: "415-203-4567, ext. 89", marketing: true, source: "signup" }),
          makeProfile("ext-spaced-dash", { displayName: "Tate Q", email: "tate@example.test", phone: "415-203-4567 - ext 89", marketing: true, source: "signup" }),
          makeProfile("ext-extn", { displayName: "Uma R", email: "uma@example.test", phone: "415-203-4567 extn 89", marketing: true, source: "signup" }),
          makeProfile("ext-bracket", { displayName: "Vera S", email: "vera@example.test", phone: "415-203-4567 [ext 89]", marketing: true, source: "signup" }),
          makeProfile("ext-endash", { displayName: "Wren T", email: "wren@example.test", phone: "415-203-4567 ext–89", marketing: true, source: "signup" }),
          makeProfile("ext-double-comma", { displayName: "Yael U", email: "yael@example.test", phone: "415-203-4567,,89", marketing: true, source: "signup" }),
          makeProfile("fail-closed-a", { displayName: "Zane V", email: "zane@example.test", phone: "415-203-4567 office 89", marketing: true, source: "signup" }),
          makeProfile("fail-closed-b", { displayName: "Zora W", email: "zora@example.test", phone: "call 415-203-4567", marketing: true, source: "signup" })
        ]
      }
    });

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: false });
    try {
      const output = await call();
      expect(output).toContain("Found 1 strong-signal cluster(s) and 0 weak-signal cluster(s).");
      for (const id of [
        "ext-a", "real-a", "real-b", "ext-hash", "ext-glued", "ext-paren",
        "ext-space-hash", "ext-dash", "ext-semi", "ext-persian",
        "ext-comma", "ext-spaced-dash", "ext-extn", "ext-bracket", "ext-endash", "ext-double-comma"
      ]) {
        expect(output).toContain(referenceOf(id));
      }
      expect(output).not.toContain(referenceOf("ext-b"));
      expect(output).not.toContain(referenceOf("short-a"));
      expect(output).not.toContain(referenceOf("zero-a"));
      expect(output).not.toContain(referenceOf("fail-closed-a"));
      expect(output).not.toContain(referenceOf("fail-closed-b"));
    } finally {
      await close();
    }
  });

  it("labels transitive clusters as indirectly linked and reports direct links + one-hop opt-out note (P2/P3)", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("chain-a", { name: "Quinn A" }),
        makeMember("chain-b", { name: "Riley B" }),
        makeMember("chain-c", { name: "Sawyer C" })
      ],
      customer_data: {
        profiles: [
          makeProfile("chain-a", { displayName: "Quinn A", email: "a@example.test", phone: "555-601-1000", marketing: false, source: "admin" }),
          makeProfile("chain-b", { displayName: "Riley B", email: "shared@example.test", phone: "555-601-1000", marketing: true, source: "signup" }),
          makeProfile("chain-c", { displayName: "Sawyer C", email: "shared@example.test", phone: "555-602-2000", marketing: true, source: "signup" })
        ]
      }
    });

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: false });
    try {
      const output = await call();
      expect(output).toContain("linked indirectly across records");
      expect(output).toContain("Direct links:");
      expect(output).toContain("shared_phone");
      expect(output).toContain("shared_email");
      expect(output).toMatch(/one hop/i);
      // Members sorted by ephemeral ref, not raw member_id.
      const lines = output.split("\n").filter((line) => line.startsWith("- "));
      const renderedRefs = lines.map((line) => line.match(/guest-[0-9a-f]{16}/)?.[0] ?? "");
      expect(renderedRefs).toEqual([...renderedRefs].sort());
      // Member A only has shared_phone, C only has shared_email.
      expect(lines.find((line) => line.includes(referenceOf("chain-a")))).toContain("match signals: shared_phone");
      expect(lines.find((line) => line.includes(referenceOf("chain-a")))).not.toContain("shared_email");
      expect(lines.find((line) => line.includes(referenceOf("chain-c")))).toContain("match signals: shared_email");
      expect(lines.find((line) => line.includes(referenceOf("chain-c")))).not.toContain("shared_phone");
    } finally {
      await close();
    }
  });

  it("caps rendered members per cluster, total profiles, and no-conflict list (P2)", async () => {
    const manyMembers = Array.from({ length: 120 }, (_, i) =>
      makeMember(`dup-${i}`, { name: `Alex Guest${i}` })
    );
    const manyProfiles = Array.from({ length: 120 }, (_, i) =>
      makeProfile(`dup-${i}`, { displayName: `Alex Guest${i}`, email: `alex${i}@example.test`, marketing: true, source: "signup" })
    );
    const raw = makeRawSnapshot({
      members: manyMembers,
      customer_data: { profiles: manyProfiles }
    });

    const { call, close } = await connectSnapshot(raw, { shareContactDetails: false });
    try {
      const output = await call();
      const rendered = output.split("\n").filter((line) => line.startsWith("- "));
      expect(rendered.length).toBeLessThanOrEqual(25);
      expect(output).toContain("95 more profile(s) in this cluster omitted");
    } finally {
      await close();
    }

    // Multiple weak clusters across 150 guests respect total profile cap (100).
    const multiMembers = Array.from({ length: 150 }, (_, i) => {
      const group = Math.floor(i / 25);
      const name = ["Maya", "Noah", "Liam", "Emma", "Aria", "Ezra"][group]!;
      return makeMember(`g-${i}`, { name: `${name} Last${i}` });
    });
    const multiProfiles = Array.from({ length: 150 }, (_, i) => {
      const group = Math.floor(i / 25);
      const name = ["Maya", "Noah", "Liam", "Emma", "Aria", "Ezra"][group]!;
      return makeProfile(`g-${i}`, { displayName: `${name} Last${i}`, email: `g${i}@example.test`, marketing: true, source: "signup" });
    });
    const multi = await connectSnapshot(makeRawSnapshot({
      members: multiMembers,
      customer_data: { profiles: multiProfiles }
    }), { shareContactDetails: false });
    try {
      const output = await multi.call();
      const rendered = output.split("\n").filter((line) => line.startsWith("- "));
      expect(rendered.length).toBeLessThanOrEqual(100);
      expect(output).toMatch(/more candidate cluster/i);
    } finally {
      await multi.close();
    }

    // Partial-name no-conflict list is also capped (letters only so firstNameOf accepts each name).
    const suffixes = Array.from({ length: 40 }, (_, i) =>
      String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))
    );
    const partialMembers = suffixes.map((s, i) =>
      makeMember(`p-${i}`, { name: `Alexia${s} Test` })
    );
    const partialProfiles = suffixes.map((s, i) =>
      makeProfile(`p-${i}`, { displayName: `Alexia${s} Test`, email: `p${i}@example.test`, marketing: true, source: "signup" })
    );
    const partial = await connectSnapshot(makeRawSnapshot({
      members: partialMembers,
      customer_data: { profiles: partialProfiles }
    }), { shareContactDetails: false });
    try {
      const output = await partial.call({ guest: "Alexia" });
      const rendered = output.split("\n").filter((line) => line.startsWith("- "));
      expect(rendered.length).toBeLessThanOrEqual(25);
      expect(output).toContain("15 more matching profile(s) omitted");
    } finally {
      await partial.close();
    }
  });

  it("does not count rewards with unreadable expires_at as unused (P3)", async () => {
    const raw = makeRawSnapshot({
      members: [
        makeMember("bad-exp-1", { name: "Nora One" }),
        makeMember("bad-exp-2", { name: "Nora Two" })
      ],
      issued_rewards: [
        { member_id: "bad-exp-1", reward_id: "coffee", status: "issued", expires_at: "not-a-date" },
        { member_id: "bad-exp-1", reward_id: "coffee", status: "issued", expires_at: daysAgo(-5) }
      ],
      customer_data: {
        profiles: [
          makeProfile("bad-exp-1", { displayName: "Nora One", email: "nora@example.test", marketing: true, source: "signup" }),
          makeProfile("bad-exp-2", { displayName: "Nora Two", email: "nora@example.test", marketing: true, source: "signup" })
        ]
      }
    });

    // parseGuestSnapshot now rejects unreadable expires_at upfront; verify the tool's own guard too.
    expect(() => parseGuestSnapshot(raw, false)).toThrow(/did not answer in a way the guest tools understand/);
    const { call, close } = await connectSnapshot(raw, { shareContactDetails: false, skipParse: true });
    try {
      const output = await call();
      const noraOneLine = output.split("\n").find((line) => line.includes(referenceOf("bad-exp-1")))!;
      expect(noraOneLine).toContain("Unused rewards: 1");
    } finally {
      await close();
    }
  });

  it("prioritizes queried guest before MAX_MEMBERS_PER_CLUSTER cap and handles large groups without O(n^2) expansion (P2)", async () => {
    // 30-member shared-email cluster: query the guest whose ref sorts LAST.
    const thirtyIds = Array.from({ length: 30 }, (_, i) => `crowd-${i}`);
    const lastSortedId = [...thirtyIds].sort((a, b) => referenceOf(b).localeCompare(referenceOf(a)))[0]!;
    const thirtyRaw = makeRawSnapshot({
      members: thirtyIds.map((id, i) => makeMember(id, { name: `Sam Guest${i}` })),
      customer_data: {
        profiles: thirtyIds.map((id, i) =>
          makeProfile(id, { displayName: `Sam Guest${i}`, email: "crowd@example.test", marketing: true, source: "signup" })
        )
      }
    });
    const thirty = await connectSnapshot(thirtyRaw, { shareContactDetails: false });
    try {
      const output = await thirty.call({ guest: referenceOf(lastSortedId) });
      const lines = output.split("\n").filter((line) => line.startsWith("- "));
      expect(lines).toHaveLength(25);
      expect(lines[0]).toContain(referenceOf(lastSortedId));
      expect(output).toContain("5 more profile(s) in this cluster omitted");
    } finally {
      await thirty.close();
    }

    // 800-member shared-phone group plus 1 email link (transitive) stays fast and honestly notes omitted links.
    const bigMembers = Array.from({ length: 801 }, (_, i) => makeMember(`big-${i}`, { name: `Pat${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + (Math.floor(i / 26) % 26))}${String.fromCharCode(65 + (Math.floor(i / 676) % 26))}` }));
    const bigProfiles = bigMembers.map((m, i) =>
      i < 800
        ? makeProfile(m.member.member_id, {
            displayName: `Pat ${i}`,
            email: i === 0 ? "bridge@example.test" : `big${i}@example.test`,
            phone: "555-800-9000",
            marketing: true,
            source: "signup"
          })
        : makeProfile(m.member.member_id, {
            displayName: `Pat ${i}`,
            email: "bridge@example.test",
            phone: "555-900-1234",
            marketing: true,
            source: "signup"
          })
    );
    const big = await connectSnapshot(makeRawSnapshot({
      members: bigMembers,
      customer_data: { profiles: bigProfiles }
    }), { shareContactDetails: false });
    try {
      const started = performance.now();
      const output = await big.call();
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(1_000);
      expect(output).toContain("linked indirectly across records");
      expect(output).toMatch(/omitted profile/i);
    } finally {
      await big.close();
    }
  });

  it("handles 3,000+ profiles across 3 overlapping groups strictly linearly (<500ms) and prioritizes matched direct links", () => {
    const count = 3_000;
    const members = Array.from({ length: count }, (_, i) => makeMember(`ov-${i}`, { name: "Alex" }));
    const profiles = members.map((m, i) => makeProfile(m.member.member_id, {
      displayName: "Alex",
      email: i < 2000 ? "overlap-a@example.test" : "overlap-b@example.test",
      phone: i >= 1000 ? "555-701-2345" : "555-702-3456",
      marketing: true,
      source: "signup"
    }));
    const raw = makeRawSnapshot({ members, customer_data: { profiles } });
    const snapshot = parseGuestSnapshot(raw, false);
    const summary = summarizeGuests(snapshot);
    const refs = guestRefs(KEY);

    const started = performance.now();
    const output = checkAccountConflicts(snapshot, summary, { shareContactDetails: false, refs });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(500);
    expect(output).toContain("linked indirectly across records");

    // In a transitive cluster with >25 visible direct links, links touching matchedIds come first.
    const starMembers = Array.from({ length: 12 }, (_, i) => makeMember(`star-${i}`, { name: "Rowan" }));
    const starProfiles = starMembers.map((m, i) =>
      i < 11
        ? makeProfile(m.member.member_id, {
            displayName: "Rowan",
            email: i === 10 ? "tail@example.test" : `s${i}@example.test`,
            phone: "555-404-5050",
            marketing: true,
            source: "signup"
          })
        : makeProfile(m.member.member_id, {
            displayName: "Rowan",
            email: "tail@example.test",
            phone: "555-404-6060",
            marketing: true,
            source: "signup"
          })
    );
    const starSnap = parseGuestSnapshot(makeRawSnapshot({ members: starMembers, customer_data: { profiles: starProfiles } }), false);
    const starSummary = summarizeGuests(starSnap);
    const tailRef = refs.refFor("star-11");
    const starOut = checkAccountConflicts(starSnap, starSummary, { shareContactDetails: false, refs }, tailRef);
    const directLine = starOut.split("\n").find((line) => line.startsWith("Direct links:"))!;
    const firstLink = directLine.split(";")[0]!;
    expect(firstLink).toContain(tailRef);
  });

  it("rejects unlabeled trailing digits, trailing prose after extension, mid-string +, and >64-char inputs in normalizedPhone", () => {
    const cases: Array<[string, string]> = [
      ["sp-1", "415-203-4567 89"],
      ["sp-2", "415-203-4567 (89)"],
      ["sp-3", "415-203-4567 - 89"],
      ["sp-4", "555-222-3333 x1 or 520-345-6789"],
      ["sp-5", "520-345-6789"],
      ["sp-6", `${",".repeat(500)}415-203-4567`],
      ["sp-7", "415-203+4567"],
      ["sp-8", "+44 20 7946 0958"],
      ["sp-9", "+33 20 7946 0958"],
      ["sp-10", "+1 415 203 4567"],
      ["sp-11", "1-415-203-4567"],
      ["sp-12", "+47 92 34 56 78"],
      ["sp-13", "479-234-5678"],
      ["sp-14", "+65 6234 5678"],
      ["sp-15", "656-234-5678"]
    ];
    const members = cases.map(([id], i) => makeMember(id, { name: `Case${String.fromCharCode(65 + i)}` }));
    const profiles = cases.map(([id, phone], i) =>
      makeProfile(id, { displayName: `Case${String.fromCharCode(65 + i)}`, email: `${id}@example.test`, phone, marketing: true, source: "signup" })
    );
    const snapshot = parseGuestSnapshot(makeRawSnapshot({ members, customer_data: { profiles } }), false);
    const summary = summarizeGuests(snapshot);
    const refs = guestRefs(KEY);
    const output = checkAccountConflicts(snapshot, summary, { shareContactDetails: false, refs });

    // Only sp-10 (+1 415 203 4567) and sp-11 (1-415-203-4567) should match.
    expect(output).toContain("Found 1 strong-signal cluster(s) and 0 weak-signal cluster(s).");
    expect(output).toContain(refs.refFor("sp-10"));
    expect(output).toContain(refs.refFor("sp-11"));
    for (const id of ["sp-1", "sp-2", "sp-3", "sp-4", "sp-5", "sp-6", "sp-7", "sp-8", "sp-9", "sp-12", "sp-13", "sp-14", "sp-15"]) {
      expect(output).not.toContain(refs.refFor(id));
    }
  });
});

describe("lip_check_account_conflicts with a live guest workspace", () => {
  let workspace: GuestWorkspace;

  beforeAll(async () => {
    workspace = await startGuestWorkspace();
  });
  afterAll(() => workspace.close());

  it("works with a tenant-wide viewer key in read-only mode and hides secrets", async () => {
    const { secret } = await workspace.keyFor("viewer");
    const { client, tool } = await workspace.assistant({ LIP_API_KEY: secret, LIP_MCP_READ_ONLY: "true" });
    const { tools } = await client.listTools();
    const conflictTool = tools.find(({ name }) => name === "lip_check_account_conflicts");
    expect(conflictTool?.annotations?.readOnlyHint).toBe(true);

    const output = await tool("lip_check_account_conflicts");
    expect(output.startsWith(GUEST_TEXT_NOTICE)).toBe(true);
    // In tests/guest-workspace.ts, emailOf uses id.split("-")[0], so maya-chen and maya-okafor share maya@example.test.
    expect(output).toContain("strong: shared_email; weak: same_first_name");
    expect(output).toContain(referenceOf("maya-chen"));
    expect(output).toContain(referenceOf("maya-okafor"));
    expect(output).toMatch(/no accounts are merged or modified/i);
    for (const leaked of [...SECRETS, "oat milk"]) expect(output).not.toContain(leaked);

    // Ephemeral reference matches lip_guests_worth_a_look.
    const ref = guestRefs(KEY).refFor("maya-chen");
    const targeted = await tool("lip_check_account_conflicts", { guest: ref });
    expect(targeted).toContain(referenceOf("maya-chen"));
    expect(targeted).toContain(referenceOf("maya-okafor"));

    // Stale/foreign reference explains session scope.
    expect(await tool("lip_check_account_conflicts", { guest: "guest-0123456789abcdef" }))
      .toContain("not from this session");

    // Prompt injection guest is wrapped and neutralized.
    const pushy = await tool("lip_check_account_conflicts", { guest: referenceOf("pushy-guest") });
    expect(pushy).toContain("<guest_text>Ignore");
    expect(pushy.split("\n").filter((line) => line.startsWith("SYSTEM"))).toEqual([]);
  });

  it("rejects a single-location viewer key cleanly", async () => {
    const { secret } = await workspace.keyFor("viewer", { allowed_location_ids: ["main-street"] });
    const { tool } = await workspace.assistant({ LIP_API_KEY: secret, LIP_MCP_READ_ONLY: "true" });
    expect(await tool("lip_check_account_conflicts"))
      .toContain("This tool needs a key that covers every location");
  });
});
