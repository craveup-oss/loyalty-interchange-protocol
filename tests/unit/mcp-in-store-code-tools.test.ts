import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IdSchema, IssuedRewardArtifactSchema, validate } from "@loyalty-interchange/protocol";
import { parseGuestSnapshot } from "../../packages/mcp/src/guest-snapshot.js";
import { GUEST_TEXT_NOTICE } from "../../packages/mcp/src/guest-text.js";
import { previewInStoreToken } from "../../packages/mcp/src/in-store-code-tools.js";
import { buildLipMcpServer, type Workspace } from "../../packages/mcp/src/tools.js";
import { KEY, REFERENCE, referenceOf, startGuestWorkspace, type GuestWorkspace } from "../guest-workspace.js";

const NOW = "2026-12-29T18:00:00.000Z";
const FUTURE_REWARD = "2027-01-28T18:00:00.000Z";
const FUTURE_HOLD = "2026-12-29T19:00:00.000Z";
const PAST_HOLD = "2026-12-29T16:00:00.000Z";
const PAST_REWARD = "2026-12-01T18:00:00.000Z";
const ISSUED = "2026-12-20T18:00:00.000Z";
const SECRET_CODE = "SECRET-CODE-7777";
const SECRET_QR = "lip-qr://secret-in-store-9999";
const CANCELLATION_PII = "Cancelled for Maya Chen maya@example.test +1 555 010 0101";

function rawSnapshot() {
  return {
    generated_at: NOW,
    program: {
      name: "Corner Rewards",
      earning: { rate: { unit: "stamps" } },
      rewards: [
        { reward_id: "free-coffee", name: "Free coffee", cost: { amount: 8, unit: "stamps" } },
        { reward_id: "free-pastry", name: "Free pastry", cost: { amount: 5, unit: "stamps" } },
        { reward_id: "free-tea", name: "Free tea", cost: { amount: 6, unit: "stamps" } }
      ]
    },
    members: [
      {
        member: {
          member_id: "maya-chen-raw-id",
          status: "active",
          joined_at: "2026-09-01T12:00:00.000Z",
          attributes: { name: "Maya Chen", email: "maya@example.test", phone: "+1 555 010 0101", marketing_consent: true }
        },
        balance: { unit: "stamps", available: 3 }
      },
      {
        member: {
          member_id: "maya-okafor-raw-id",
          status: "active",
          joined_at: "2026-10-01T12:00:00.000Z",
          attributes: { name: "Maya Okafor", email: "okafor@example.test", phone: "+1 555 010 0202", marketing_consent: true }
        },
        balance: { unit: "stamps", available: 1 }
      },
      {
        member: {
          member_id: "erased-guest-raw-id",
          status: "closed",
          joined_at: "2026-08-01T12:00:00.000Z",
          identities: [{ issuer: "lip-erasure" }],
          attributes: { name: "Residual Name", email: "residual@example.test", phone: "+1 555 010 0999" }
        },
        balance: { unit: "stamps", available: 0 }
      }
    ],
    ledger: [],
    issued_rewards: [
      {
        issued_reward_id: "ir-ready-code",
        member_id: "maya-chen-raw-id",
        reward_id: "free-coffee",
        status: "issued",
        issued_at: ISSUED,
        expires_at: FUTURE_REWARD,
        artifact: { type: "code", value: SECRET_CODE }
      },
      {
        issued_reward_id: "ir-ready-none",
        member_id: "maya-chen-raw-id",
        reward_id: "free-tea",
        status: "issued",
        issued_at: "2026-12-21T18:00:00.000Z",
        expires_at: FUTURE_REWARD
      },
      {
        issued_reward_id: "ir-reserved-online",
        member_id: "maya-chen-raw-id",
        reward_id: "free-pastry",
        status: "issued",
        issued_at: "2026-12-22T18:00:00.000Z",
        expires_at: FUTURE_REWARD,
        artifact: { type: "qr_code", value: SECRET_QR }
      },
      {
        issued_reward_id: "ir-past-due-hold",
        member_id: "maya-chen-raw-id",
        reward_id: "free-coffee",
        status: "issued",
        issued_at: "2026-11-01T12:00:00.000Z",
        expires_at: PAST_REWARD,
        artifact: { type: "qr_code", value: "lip-qr://stuck-hold-secret" }
      },
      {
        issued_reward_id: "ir-expired-id",
        member_id: "maya-chen-raw-id",
        reward_id: "free-pastry",
        status: "issued",
        issued_at: "2026-10-01T12:00:00.000Z",
        expires_at: PAST_REWARD
      },
      {
        issued_reward_id: "ir-redeemed-id",
        member_id: "maya-chen-raw-id",
        reward_id: "free-tea",
        status: "redeemed",
        issued_at: "2026-10-02T12:00:00.000Z",
        redeemed_at: "2026-10-03T12:00:00.000Z"
      },
      {
        issued_reward_id: "ir-cancelled-id",
        member_id: "maya-chen-raw-id",
        reward_id: "free-coffee",
        status: "cancelled",
        issued_at: "2026-10-04T12:00:00.000Z",
        cancelled_at: "2026-10-05T12:00:00.000Z",
        cancellation_reason: CANCELLATION_PII
      }
    ],
    reservations: [
      {
        reservation_id: "res-secret-online",
        redemption_id: "red-secret-online",
        member_id: "maya-chen-raw-id",
        reward_id: "free-pastry",
        issued_reward_id: "ir-reserved-online",
        order_id: "ord-maya-chen-raw-id-online",
        location_id: "web-flagship",
        status: "reserved",
        created_at: "2026-12-29T17:50:00.000Z",
        expires_at: FUTURE_HOLD,
        cost: { unit: "stamps", amount: 0 }
      },
      {
        reservation_id: "res-secret-stuck",
        redemption_id: "red-secret-stuck",
        member_id: "maya-chen-raw-id",
        reward_id: "free-coffee",
        issued_reward_id: "ir-past-due-hold",
        order_id: "ord-stuck-42",
        location_id: "loc-maya-chen-raw-id",
        status: "reserved",
        created_at: "2026-12-29T15:00:00.000Z",
        expires_at: PAST_HOLD,
        cost: { unit: "stamps", amount: 0 }
      },
      {
        reservation_id: "res-secret-balance",
        redemption_id: "red-secret-balance",
        member_id: "maya-chen-raw-id",
        reward_id: "free-tea",
        order_id: "ord-balance-77",
        location_id: "main-street",
        status: "reserved",
        created_at: "2026-12-29T15:10:00.000Z",
        expires_at: PAST_HOLD,
        cost: { unit: "stamps", amount: 6 }
      },
      {
        reservation_id: "res-captured-hist",
        redemption_id: "red-captured-hist",
        member_id: "maya-chen-raw-id",
        reward_id: "free-tea",
        order_id: "ord-old-9",
        status: "captured",
        created_at: "2026-10-02T12:00:00.000Z",
        expires_at: "2026-10-02T12:15:00.000Z"
      }
    ],
    customer_data: {
      profiles: [
        {
          member_id: "maya-chen-raw-id",
          display_name: "Maya Chen",
          email: "maya@example.test",
          phone: "+1 555 010 0101",
          birth_date: "1990-04-12",
          consent: { marketing: true, source: "signup" }
        },
        {
          member_id: "erased-guest-raw-id",
          display_name: "Residual Name",
          email: "residual@example.test",
          phone: "+1 555 010 0999",
          consent: { marketing: false, source: "signup" }
        }
      ]
    }
  };
}

function mockWorkspace(snapshot = rawSnapshot()): Workspace {
  return {
    status: async () => "Live program: Corner Rewards",
    preview: async () => "Orders to first reward: 8",
    draft: async () => "Draft saved.",
    guests: async (keepContactDetails) => parseGuestSnapshot(snapshot, keepContactDetails),
    listRewards: async () => "No rewards.",
    addRewardDraft: async () => "Draft reward added."
  };
}

async function connect(options: { readOnly?: boolean; shareContactDetails?: boolean; workspace?: Workspace } = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildLipMcpServer({
    readOnly: options.readOnly ?? true,
    shareContactDetails: options.shareContactDetails ?? false,
    referenceKey: KEY,
    workspace: () => options.workspace ?? mockWorkspace()
  });
  const client = new Client({ name: "in-store-code-tools-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args });
  const tool = async (name: string, args: Record<string, unknown> = {}) =>
    ((await call(name, args)).content as Array<{ text: string }>)[0]!.text;
  return { client, call, tool };
}

function extractJsonBlock(text: string): unknown {
  const match = text.match(/```json\n([\s\S]*?)\n```/);
  if (!match) throw new Error(`Missing JSON block in:\n${text}`);
  return JSON.parse(match[1]!);
}

describe("lip_check_redemption_conflicts", () => {
  it("separates past-due holds, online reservations, ready-in-store rewards, and inactive history without leaking secrets", async () => {
    const { client, tool } = await connect();
    const mayaRef = referenceOf("maya-chen-raw-id");
    const output = await tool("lip_check_redemption_conflicts", { guest: mayaRef });

    expect(output).toContain(GUEST_TEXT_NOTICE);
    expect(output).toContain(`Guest: <guest_text>Maya</guest_text> (reference ${mayaRef})`);
    expect(output).toContain("Summary: 2 past-due hold(s), 1 reserved online, 2 ready for in-store scan, 3 redeemed/expired/cancelled.");
    expect(output).toContain("## Past-due reservations (stuck holds — reconcile/release in Admin)");
    expect(output).toContain("## Reserved for online checkout (do NOT scan in-store)");
    expect(output).toContain("## Available for in-store scan");
    expect(output).toContain("## Redeemed, expired, or cancelled");
    expect(output).toContain("balance reservation (no issued coupon)");
    expect(output).toContain("reward expiry passed Dec 1, 2026, still held by reservation");
    expect(output).toContain("hold expired Dec 29, 2026 (past-due — release/reconcile in Admin)");
    expect(output).toContain("artifact: code (value hidden)");
    expect(output).toContain("artifact: qr_code (value hidden)");
    expect(output).toContain("artifact: none");
    expect(output).toContain("cancellation reason on record");
    expect(output).toContain("Historical reservations (non-active): 1 captured, 0 reversed, 0 expired.");
    expect(output).toContain("RedemptionReservation records do not store channel");

    // Member ID substrings inside order_id/location_id are redacted.
    expect(output).toContain("ord-[redacted]-online");
    expect(output).toContain("loc-[redacted]");

    for (const secret of [
      "maya-chen-raw-id",
      "ir-ready-code",
      "ir-ready-none",
      "ir-reserved-online",
      "ir-past-due-hold",
      "ir-expired-id",
      "ir-redeemed-id",
      "ir-cancelled-id",
      "res-secret-online",
      "res-secret-stuck",
      "res-secret-balance",
      "res-captured-hist",
      "red-secret-online",
      SECRET_CODE,
      SECRET_QR,
      "lip-qr://stuck-hold-secret",
      "Cancelled for",
      "maya@example.test",
      "+1 555 010 0101",
      "1990-04-12",
      "Chen"
    ]) {
      expect(output).not.toContain(secret);
    }

    await client.close();
  });

  it("handles orphan active reservations and reward state mismatches cleanly", async () => {
    const base = rawSnapshot();
    base.issued_rewards = [
      {
        issued_reward_id: "ir-already-redeemed",
        member_id: "maya-chen-raw-id",
        reward_id: "free-coffee",
        status: "redeemed",
        issued_at: "2026-11-01T12:00:00.000Z",
        redeemed_at: "2026-11-02T12:00:00.000Z"
      }
    ];
    base.reservations = [
      {
        reservation_id: "res-mismatch",
        redemption_id: "red-mismatch",
        member_id: "maya-chen-raw-id",
        reward_id: "free-coffee",
        issued_reward_id: "ir-already-redeemed",
        order_id: "ord-mismatch",
        status: "reserved",
        created_at: "2026-12-29T17:00:00.000Z",
        expires_at: FUTURE_HOLD,
        cost: { unit: "stamps", amount: 0 }
      },
      {
        reservation_id: "res-orphan",
        redemption_id: "red-orphan",
        member_id: "maya-chen-raw-id",
        reward_id: "free-pastry",
        issued_reward_id: "ir-missing",
        order_id: "ord-orphan",
        status: "reserved",
        created_at: "2026-12-29T15:00:00.000Z",
        expires_at: PAST_HOLD,
        cost: { unit: "stamps", amount: 0 }
      }
    ];

    const { client, tool } = await connect({ workspace: mockWorkspace(base) });
    const output = await tool("lip_check_redemption_conflicts", { guest: referenceOf("maya-chen-raw-id") });
    expect(output).toContain("reward state mismatch (issued reward is redeemed while reservation is still reserved)");
    expect(output).toContain("no matching issued reward row on record for this guest");
    expect(output).not.toContain("ir-already-redeemed");
    expect(output).not.toContain("ir-missing");
    await client.close();
  });

  it("handles erased and ambiguous guests safely", async () => {
    const { client, tool } = await connect({ shareContactDetails: true });

    const erased = await tool("lip_check_redemption_conflicts", { guest: referenceOf("erased-guest-raw-id") });
    expect(erased).toContain("No name on record");
    expect(erased).toContain("erased account; personal details are omitted.");
    expect(erased).not.toContain("Residual");
    expect(erased).not.toContain("residual@example.test");
    expect(erased).not.toContain("erased-guest-raw-id");

    const ambiguous = await tool("lip_check_redemption_conflicts", { guest: "Maya" });
    expect(ambiguous).toContain("2 guests match");
    expect(ambiguous.match(REFERENCE)).toEqual([
      referenceOf("maya-chen-raw-id"),
      referenceOf("maya-okafor-raw-id")
    ]);
    expect(ambiguous).not.toContain("Free coffee");
    expect(ambiguous).not.toContain("Chen");
    expect(ambiguous).not.toContain("Okafor");
    expect(ambiguous).toContain("lip_check_redemption_conflicts");

    expect(await tool("lip_check_redemption_conflicts", { guest: "guest-0000000000000000" }))
      .toContain("not from this session");

    await client.close();
  });

  it("caps output at 50 items while prioritizing past-due holds and active online reservations first", async () => {
    const base = rawSnapshot();
    const manyRedeemed = Array.from({ length: 50 }, (_, index) => ({
      issued_reward_id: `ir-old-${index}`,
      member_id: "maya-chen-raw-id",
      reward_id: "free-tea",
      status: "redeemed",
      issued_at: "2026-10-01T12:00:00.000Z",
      redeemed_at: "2026-10-02T12:00:00.000Z"
    }));
    const activeOnline = {
      issued_reward_id: "ir-online-top",
      member_id: "maya-chen-raw-id",
      reward_id: "free-pastry",
      status: "issued",
      issued_at: ISSUED,
      expires_at: FUTURE_REWARD,
      artifact: { type: "code", value: "SECRET-TOP-ONLINE" }
    };
    const pastDue = {
      issued_reward_id: "ir-stuck-top",
      member_id: "maya-chen-raw-id",
      reward_id: "free-coffee",
      status: "issued",
      issued_at: ISSUED,
      expires_at: FUTURE_REWARD,
      artifact: { type: "qr_code", value: "lip-qr://top-stuck" }
    };
    const readyOne = {
      issued_reward_id: "ir-ready-top",
      member_id: "maya-chen-raw-id",
      reward_id: "free-coffee",
      status: "issued",
      issued_at: ISSUED,
      expires_at: FUTURE_REWARD
    };

    const { client, tool } = await connect({
      workspace: mockWorkspace({
        ...base,
        issued_rewards: [...manyRedeemed, activeOnline, pastDue, readyOne],
        reservations: [
          {
            member_id: "maya-chen-raw-id",
            reward_id: "free-pastry",
            issued_reward_id: "ir-online-top",
            order_id: "ord-online-top",
            status: "reserved",
            expires_at: FUTURE_HOLD
          },
          {
            member_id: "maya-chen-raw-id",
            reward_id: "free-coffee",
            issued_reward_id: "ir-stuck-top",
            order_id: "ord-stuck-top",
            status: "reserved",
            expires_at: PAST_HOLD
          }
        ]
      })
    });

    const output = await tool("lip_check_redemption_conflicts", { guest: referenceOf("maya-chen-raw-id") });
    const rows = output.match(/^- \[(?:past-due hold|reserved online — do NOT scan in-store|ready in-store|redeemed|expired|cancelled)\]/gm) ?? [];
    expect(rows).toHaveLength(50);
    expect(rows[0]).toBe("- [past-due hold]");
    expect(rows[1]).toBe("- [reserved online — do NOT scan in-store]");
    expect(rows[2]).toBe("- [ready in-store]");
    expect(output).toContain("3 more items omitted");
    expect(output).not.toContain("SECRET-TOP-ONLINE");
    expect(output).not.toContain("lip-qr://top-stuck");
    await client.close();
  });

  it("drops reservation internal/cost fields in parseGuestSnapshot and rejects unreadable reservation expires_at", () => {
    const raw = rawSnapshot();
    const parsed = JSON.stringify(parseGuestSnapshot(raw, false));
    expect(parsed).not.toContain("res-secret-online");
    expect(parsed).not.toContain("red-secret-online");
    expect(parsed).not.toContain(SECRET_CODE);
    expect(parsed).not.toContain(SECRET_QR);
    expect(parsed).toContain("ord-stuck-42");

    const bad = rawSnapshot();
    bad.reservations[0]!.expires_at = "invalid-date";
    expect(() => parseGuestSnapshot(bad, false)).toThrow(/did not answer in a way the guest tools understand/);
  });
});

describe("lip_preview_in_store_token", () => {
  it("builds a deterministic placeholder token spec with guardrails and honest protocol boundary note", async () => {
    const { client, tool } = await connect();
    const preview = await tool("lip_preview_in_store_token", {
      reward_id: "free-coffee",
      ttl_seconds: 180,
      channel: "kiosk",
      location_id: "main-street",
      guest_ref_or_placeholder: "member-placeholder-42"
    });

    expect(preview).toMatch(/PREVIEW ONLY.*nothing was generated, reserved, issued, saved, or sent/i);
    expect(preview).toContain("<SINGLE_USE_TOKEN_GENERATED_SERVER_SIDE>");
    expect(preview).toContain("Single-use atomic consumption");
    expect(preview).toContain("Channel-scoped");
    expect(preview).toContain("POST /lip/v1/redemptions/reserve");
    expect(preview).toContain("Idempotency key pattern");
    expect(preview).toContain("Automatic TTL expiry");
    expect(preview).toContain("BFF/POS adapter layer rather than core protocol today");

    const contract = extractJsonBlock(preview) as Record<string, unknown>;
    expect(contract).toMatchObject({
      token: "<SINGLE_USE_TOKEN_GENERATED_SERVER_SIDE>",
      single_use: true,
      reward_id: "free-coffee",
      member_id: "member-placeholder-42",
      channel: "kiosk",
      location_id: "main-street",
      ttl_seconds: 180
    });
    expect(validate(IdSchema, contract["reward_id"])).toMatchObject({ ok: true });
    expect(validate(IssuedRewardArtifactSchema, contract["artifact_mapping"])).toMatchObject({ ok: true });

    // Pure preview never generates random secrets.
    const fixed = new Date(NOW);
    expect(previewInStoreToken({ reward_id: "free-coffee" }, fixed))
      .toBe(previewInStoreToken({ reward_id: "free-coffee" }, fixed));

    await client.close();
  });

  it("enforces short-lived TTL bounds (60..900 seconds) and replaces session references", async () => {
    const { client, call, tool } = await connect();

    expect((await call("lip_preview_in_store_token", { reward_id: "free-coffee", ttl_seconds: 59 })).isError).toBe(true);
    expect((await call("lip_preview_in_store_token", { reward_id: "free-coffee", ttl_seconds: 901 })).isError).toBe(true);
    expect((await call("lip_preview_in_store_token", { reward_id: "free-coffee", ttl_seconds: 120.5 })).isError).toBe(true);
    expect(() => previewInStoreToken({ reward_id: "free-coffee", ttl_seconds: 30 })).toThrow(RangeError);
    expect(() => previewInStoreToken({ reward_id: "free-coffee", ttl_seconds: 901 })).toThrow(RangeError);

    const minOk = extractJsonBlock(await tool("lip_preview_in_store_token", { reward_id: "free-coffee", ttl_seconds: 60 })) as { ttl_seconds: number };
    const maxOk = extractJsonBlock(await tool("lip_preview_in_store_token", { reward_id: "free-coffee", ttl_seconds: 900 })) as { ttl_seconds: number };
    expect(minOk.ttl_seconds).toBe(60);
    expect(maxOk.ttl_seconds).toBe(900);

    const sessionRef = referenceOf("maya-chen-raw-id");
    const replaced = await tool("lip_preview_in_store_token", {
      reward_id: "free-coffee",
      channel: "in_store",
      guest_ref_or_placeholder: sessionRef
    });
    const contract = extractJsonBlock(replaced) as { member_id: string; channel: string };
    expect(contract.member_id).toBe("guest-placeholder-001");
    expect(contract.channel).toBe("in_store");
    expect(replaced).not.toContain(sessionRef);
    expect(replaced).toContain("session reference was replaced");
    expect(replaced).toContain("not a literal in OrderChannelSchema");

    await client.close();
  });

  it("reports schema errors for invalid reward_id without calling the server", async () => {
    const { client, tool } = await connect();
    const preview = await tool("lip_preview_in_store_token", {
      reward_id: "bad reward id!",
      location_id: "bad location!"
    });
    expect(preview).toContain("- reward_id (IdSchema): [fail]");
    expect(preview).toContain("- location_id (IdSchema): [fail]");
    expect(preview).toMatch(/PREVIEW ONLY/i);
    await client.close();
  });
});

describe("read-only mode and viewer key access over a live server", () => {
  let workspace: GuestWorkspace;

  beforeAll(async () => {
    workspace = await startGuestWorkspace();
  });
  afterAll(() => workspace.close());

  it("exposes both tools as read-only to a tenant-wide viewer key and rejects a single-location key", async () => {
    const viewer = await workspace.keyFor("viewer");
    const { client, tool } = await workspace.assistant({ LIP_API_KEY: viewer.secret, LIP_MCP_READ_ONLY: "true" });

    const { tools } = await client.listTools();
    for (const name of ["lip_check_redemption_conflicts", "lip_preview_in_store_token"]) {
      expect(tools.find((entry) => entry.name === name)?.annotations?.readOnlyHint).toBe(true);
    }
    expect(client.getInstructions()).toContain("lip_check_redemption_conflicts");
    expect(client.getInstructions()).toContain("lip_preview_in_store_token");

    const conflicts = await tool("lip_check_redemption_conflicts", { guest: referenceOf("maya-chen") });
    expect(conflicts).toContain(`Guest: <guest_text>Maya</guest_text> (reference ${referenceOf("maya-chen")})`);
    expect(conflicts).not.toContain("maya-chen");
    expect(conflicts).not.toContain("maya@example.test");

    const preview = await tool("lip_preview_in_store_token", { reward_id: "free-coffee" });
    expect(preview).toMatch(/PREVIEW ONLY/i);
    expect(preview).toContain("<SINGLE_USE_TOKEN_GENERATED_SERVER_SIDE>");

    const singleLocation = await workspace.keyFor("viewer", { allowed_location_ids: ["main-street"] });
    const scoped = await workspace.assistant({ LIP_API_KEY: singleLocation.secret, LIP_MCP_READ_ONLY: "true" });
    expect(await scoped.tool("lip_check_redemption_conflicts", { guest: referenceOf("maya-chen") }))
      .toContain("This tool needs a key that covers every location");
  });
});
