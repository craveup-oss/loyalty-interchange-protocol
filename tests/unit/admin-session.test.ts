import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoPlatform,
  startReferenceServer,
  type DemoPlatform,
  type RunningServer,
  type TenantRole
} from "@loyalty-interchange/server";

const ROOT = "admin-session-root-key";
const HOUR = 3_600_000;

let platform: DemoPlatform;
let running: RunningServer;

beforeAll(async () => {
  platform = await createDemoPlatform({ databasePath: ":memory:" });
  running = await startReferenceServer(platform.engine, {
    apiKey: ROOT,
    rateLimit: false,
    persistState: (state) => platform.store.save(state),
    admin: { storage: platform.store.status, access: platform.access, locations: platform.locations }
  });
});
afterAll(async () => {
  await running?.close();
  await platform?.close();
});
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "performance"] }); });
afterEach(() => { vi.useRealTimers(); });

const root = () => platform.access.rootPrincipal();
const later = (ms: number) => vi.advanceTimersByTime(ms);

async function mint(role: TenantRole, extra: { expires_at?: string } = {}) {
  const { api_key, secret } = await platform.access.createApiKey({ name: role, role, ...extra }, root());
  return { key_id: api_key.key_id, secret };
}

async function signIn(secret: string) {
  const response = await fetch(`${running.url}/admin/api/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: secret })
  });
  expect(response.status).toBe(204);
  const headers = {
    cookie: response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; "),
    "x-lip-csrf": response.headers.get("x-lip-csrf-token")!,
    "content-type": "application/json"
  };
  return {
    read: async () => (await fetch(`${running.url}/admin/api/v1/maintenance`, { headers })).status,
    signedIn: async () => ((await (await fetch(`${running.url}/admin/api/v1/bootstrap`, { headers })).json()) as {
      session: { authenticated: boolean };
    }).session.authenticated,
    createKey: async () => (await fetch(`${running.url}/admin/api/v1/access/api-keys`, {
      method: "POST", headers, body: JSON.stringify({ name: "another", role: "owner" })
    })).status
  };
}

describe("Admin session", () => {
  it("stops at once when its key is revoked", async () => {
    const { key_id, secret } = await mint("admin");
    const session = await signIn(secret);
    expect(await session.read()).toBe(200);
    expect(await session.createKey()).toBe(201);
    const keys = platform.access.snapshot().api_keys.length;
    await platform.access.revokeApiKey(key_id, root());
    expect(await session.read()).toBe(401);
    expect(await session.signedIn()).toBe(false);
    expect(await session.createKey()).toBe(401);
    expect(platform.access.snapshot().api_keys).toHaveLength(keys);
  });

  it("stops when its key expires", async () => {
    const { secret } = await mint("admin", { expires_at: new Date(Date.now() + HOUR).toISOString() });
    const session = await signIn(secret);
    later(HOUR - 1_000);
    expect(await session.read()).toBe(200);
    later(1_000);
    expect(await session.read()).toBe(401);
  });

  it("lasts no longer than the old key after a rotation", async () => {
    const { key_id, secret } = await mint("admin");
    const session = await signIn(secret);
    await platform.access.rotateApiKey({ key_id, overlap_seconds: 3_600 }, root());
    expect(await session.read()).toBe(200);
    later(HOUR);
    expect(await session.read()).toBe(401);

    const second = await mint("admin");
    const immediate = await signIn(second.secret);
    await platform.access.rotateApiKey({ key_id: second.key_id, overlap_seconds: 0 }, root());
    expect(await immediate.read()).toBe(401);
  });

  it.each(["root key", "API key"])("ends eight hours after signing in with the %s", async (kind) => {
    const session = await signIn(kind === "root key" ? ROOT : (await mint("admin")).secret);
    later(8 * HOUR - 1_000);
    expect(await session.read()).toBe(200);
    expect(await session.createKey()).toBe(201);
    later(1_000);
    expect(await session.read()).toBe(401);
    expect(await session.createKey()).toBe(401);
    expect(await session.signedIn()).toBe(false);
  });

  it("is not made longer by setting the computer's clock back", async () => {
    const session = await signIn(ROOT);
    vi.setSystemTime(Date.now() - 3 * HOUR);
    later(8 * HOUR - 1_000);
    expect(await session.read()).toBe(200);
    later(1_000);
    expect(await session.read()).toBe(401);
  });

  it("uses the role and locations the key has now", async () => {
    const { key_id, secret } = await mint("admin");
    const session = await signIn(secret);
    const current = vi.spyOn(platform.access, "principalForApiKey");
    const now = (await platform.access.principalForApiKey(key_id))!;
    try {
      current.mockResolvedValue({ ...now, role: "viewer", permissions: ["admin:read"] });
      expect(await session.read()).toBe(200);
      expect(await session.createKey()).toBe(403);
      current.mockResolvedValue({ ...now, allowed_location_ids: ["loc-a"] });
      expect(await session.read()).toBe(403);
    } finally {
      current.mockRestore();
    }
  });

  it("does not keep expired sessions in memory", async () => {
    const added = vi.spyOn(Map.prototype, "set");
    let sessions: Map<string, unknown>;
    try {
      await signIn(ROOT);
      const index = added.mock.calls.findIndex(([, value]) =>
        typeof value === "object" && value !== null && "csrf" in value);
      sessions = added.mock.contexts[index] as Map<string, unknown>;
    } finally {
      added.mockRestore();
    }
    await signIn(ROOT);
    expect(sessions.size).toBeGreaterThan(1);
    later(24 * HOUR);
    await signIn(ROOT);
    expect(sessions.size).toBe(1);
  });
});
