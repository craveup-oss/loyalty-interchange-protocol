import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDemoPlatform,
  startReferenceServer,
  type DemoPlatform,
  type RunningServer
} from "@loyalty-interchange/server";
import { makeContext } from "../fixtures.js";

const ROOT = "location-scope-root-key";
const PROGRAM = "demo-foodservice";
const MEMBER = "demo-member-001";

let platform: DemoPlatform;
let running: RunningServer;
let admin: { key_id: string; secret: string };

async function call(method: string, path: string, body?: unknown, secret = admin.secret, headers: Record<string, string> = {}) {
  const response = await fetch(`${running.url}${path}`, {
    method,
    headers: {
      ...(secret ? { authorization: `Bearer ${secret}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) as Record<string, unknown> : undefined };
}

async function key(role: "owner" | "admin" | "integration" | "viewer", locations?: string[]) {
  const created = await platform.access.createApiKey({
    name: `${role} key`, role, ...(locations ? { allowed_location_ids: locations } : {})
  }, platform.access.rootPrincipal());
  return { key_id: created.api_key.key_id, secret: created.secret };
}

beforeAll(async () => {
  platform = await createDemoPlatform({ databasePath: ":memory:" });
  running = await startReferenceServer(platform.engine, {
    apiKey: ROOT,
    rateLimit: false,
    persistState: (state) => platform.store.save(state),
    admin: {
      storage: platform.store.status,
      programs: platform.programs,
      campaigns: platform.campaigns,
      customerData: platform.customerData,
      memberships: platform.memberships,
      access: platform.access,
      engagement: platform.engagement,
      locations: platform.locations,
      settings: platform.settings,
      webhookManager: platform.webhooks
    }
  });
  admin = await key("admin", ["loc-a"]);
});

afterAll(async () => {
  await running?.close();
  await platform?.close();
});

const refused = { status: 403, body: { code: "location_scoped_forbidden" } };

describe("a credential limited to some locations", () => {
  it.each([
    ["GET", "snapshot"], ["GET", "maintenance"], ["GET", "settings"], ["GET", "webhooks/health"],
    ["POST", "maintenance", { write_frozen: true }],
    ["POST", "members/inspect", { member_id: MEMBER }],
    ["POST", "members/cancel", { member_id: MEMBER }],
    ["POST", "members/erase", { member_id: MEMBER }],
    ["POST", "members/consent", { member_id: MEMBER, marketing: true }],
    ["PUT", "segments", { name: "Everyone", rules: { statuses: ["active"] } }],
    ["POST", "segments/preview", { segment_id: "any" }],
    ["POST", "segments/delete", { segment_id: "any" }],
    ["PUT", "campaigns", { name: "a", reward_id: "b", segment_id: "c" }],
    ["POST", "campaigns/status", { campaign_id: "any", status: "active" }],
    ["POST", "campaigns/run", { campaign_id: "any" }],
    ["POST", "campaigns/delete", { campaign_id: "any" }],
    ["POST", "memberships/grant", { member_id: MEMBER, plan_id: "a", valid_until: "2099-01-01T00:00:00.000Z" }],
    ["POST", "memberships/status", { member_id: MEMBER, status: "lapsed" }],
    ["PUT", "engagement/connectors", { name: "a", type: "webhook", configuration: {} }],
    ["POST", "engagement/messages", {}],
    ["PUT", "webhooks/subscription", { url: "https://hooks.example.test", secret: "0123456789abcdef0123456789abcdef" }],
    ["POST", "webhooks/deliveries/replay", { delivery_id: "any" }],
    ["POST", "setup/preview", { answers: {} }],
    ["POST", "setup/members", { csv: "a", idempotency_key: "b" }],
    ["PUT", "settings/about", {}],
    ["DELETE", "program/draft"],
    ["PATCH", "locations", {}],
    ["POST", "a-route-added-later", {}]
  ] as Array<[string, string, unknown?]>)("may not %s /admin/api/v1/%s", async (method, path, body) => {
    expect(await call(method, `/admin/api/v1/${path}`, body)).toMatchObject(refused);
  });

  it("changes nothing when a write is refused", async () => {
    const { body } = await call("GET", "/admin/api/v1/snapshot", undefined, ROOT);
    const members = body!["members"] as Array<{ member: { member_id: string; status: string } }>;
    expect(members.find(({ member }) => member.member_id === MEMBER)?.member.status).toBe("active");
    expect((body!["campaigns"] as { segments: unknown[] }).segments).not.toContainEqual(expect.objectContaining({ name: "Everyone" }));
    expect((await call("GET", "/health", undefined, "")).body).toMatchObject({ write_frozen: false });
  });

  it("can sign in, use its own locations, and sign out", async () => {
    const signedIn = await call("POST", "/admin/api/v1/session", { api_key: admin.secret }, "");
    expect(signedIn.status).toBe(204);
    const headers = {
      cookie: signedIn.headers.getSetCookie().map((value) => value.split(";")[0]).join("; "),
      "x-lip-csrf": signedIn.headers.get("x-lip-csrf-token")!
    };
    expect((await call("GET", "/admin/api/v1/bootstrap", undefined, "", headers)).body)
      .toMatchObject({ session: { authenticated: true } });
    expect((await call("PUT", "/admin/api/v1/locations", { location_id: "loc-a", name: "A" }, "", headers)).status).toBe(200);
    expect((await call("GET", "/admin/api/v1/locations", undefined, "", headers)).status).toBe(200);
    expect((await call("GET", "/admin/api/v1/reports/locations", undefined, "", headers)).status).toBe(200);
    expect(await call("POST", "/admin/api/v1/maintenance", { write_frozen: true }, "", headers)).toMatchObject(refused);
    expect((await call("POST", "/admin/api/v1/logout", undefined, "", headers)).status).toBe(204);
  });

  it("may not use the loyalty protocol, which covers every location", async () => {
    const { secret } = await key("integration", ["loc-a"]);
    const ask = { context: makeContext("scoped-read"), program_id: PROGRAM, member_id: MEMBER };
    expect(await call("GET", "/lip/v1/capabilities", undefined, secret)).toMatchObject(refused);
    expect(await call("POST", "/lip/v1/accounts/get", ask, secret)).toMatchObject(refused);
    expect(await call("POST", "/lip/v1/ledger/manual-adjustments", {
      ...ask, context: makeContext("scoped-write"), adjustment_id: "scoped", amount: 10,
      classification: "goodwill", reason: "x", qualifies_for_tier: false
    }, secret)).toMatchObject(refused);
    expect(await call("GET", "/metrics", undefined, secret)).toMatchObject(refused);

    const everywhere = await key("integration");
    expect((await call("GET", "/lip/v1/capabilities", undefined, everywhere.secret)).status).toBe(200);
    expect((await call("POST", "/lip/v1/accounts/get", ask, everywhere.secret)).status).toBe(200);
  });
});

describe("keys and users managed by a principal limited to some locations", () => {
  it("cannot revoke a key outside its own locations", async () => {
    const everywhere = await key("owner");
    const elsewhere = await key("viewer", ["loc-a", "loc-b"]);
    for (const { key_id, secret } of [everywhere, elsewhere]) {
      expect((await call("POST", "/admin/api/v1/access/api-keys/revoke", { key_id })).status).toBe(403);
      expect(await platform.access.authenticate(secret)).toBeDefined();
    }
    const inside = await key("viewer", ["loc-a"]);
    expect((await call("POST", "/admin/api/v1/access/api-keys/revoke", { key_id: inside.key_id })).status).toBe(200);
    expect(await platform.access.authenticate(inside.secret)).toBeUndefined();
  });

  it("cannot rotate a key outside its own locations", async () => {
    const { key_id } = await key("owner");
    expect((await call("POST", "/admin/api/v1/access/api-keys/rotate", { key_id, overlap_seconds: 0 })).status).toBe(403);
  });

  it("cannot create a key or user that reaches further than itself", async () => {
    for (const scope of [{}, { allowed_location_ids: ["loc-b"] }, { allowed_location_ids: ["loc-a", "loc-b"] }]) {
      expect((await call("POST", "/admin/api/v1/access/api-keys", { name: "k", role: "viewer", ...scope })).status).toBe(403);
      expect((await call("PUT", "/admin/api/v1/access/users", { email: "new@example.test", role: "viewer", ...scope })).status).toBe(403);
    }
    expect((await call("POST", "/admin/api/v1/access/api-keys", { name: "k", role: "viewer", allowed_location_ids: ["loc-a"] })).status).toBe(201);
  });

  it("cannot edit a user outside its own locations by moving them inside", async () => {
    const root = platform.access.rootPrincipal();
    const owner = await platform.access.upsertUser({ email: "owner@example.test", role: "owner" }, root);
    const neighbour = await platform.access.upsertUser({
      email: "neighbour@example.test", role: "admin", allowed_location_ids: ["loc-b"]
    }, root);
    for (const { user_id, email } of [owner, neighbour]) {
      expect((await call("PUT", "/admin/api/v1/access/users", {
        user_id, email, role: "viewer", active: false, allowed_location_ids: ["loc-a"]
      })).status).toBe(403);
    }
    expect(platform.access.snapshot().users).toEqual(expect.arrayContaining([owner, neighbour]));
  });
});
