import { request as httpRequest } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AsyncStateStore, VersionedState } from "@loyalty-interchange/storage";
import {
  AccessChangeUnconfirmedError,
  AccessControlService,
  createDemoPlatform,
  startReferenceServer,
  type AccessControlState,
  type DemoPlatform,
  type RunningServer
} from "@loyalty-interchange/server";

const ROOT = "request-principal-root-key";

let platform: DemoPlatform;
let access: AccessControlService;
let running: RunningServer;
let databaseDown: boolean;
let store: AsyncStateStore<AccessControlState>;

beforeEach(async () => {
  databaseDown = false;
  let row: VersionedState<AccessControlState> | null = null;
  platform = await createDemoPlatform({ databasePath: ":memory:" });
  store = {
    load: async () => {
      if (databaseDown) throw new Error("connection lost");
      return structuredClone(row);
    },
    save: async (state) => {
      if (databaseDown) throw new Error("connection lost");
      row = { state: structuredClone(state), revision: (row?.revision ?? 0) + 1 };
      return row.revision;
    },
    clear: async () => { row = null; },
    close: async () => undefined
  };
  access = await AccessControlService.create({ store, tenantId: "tenant-acme", tenantName: "Acme" });
  running = await startReferenceServer(platform.engine, {
    apiKey: ROOT,
    rateLimit: false,
    persistState: (state) => platform.store.save(state),
    admin: {
      storage: platform.store.status,
      access,
      locations: platform.locations,
      programs: platform.programs,
      customerData: platform.customerData,
      campaigns: platform.campaigns
    }
  });
  await platform.locations.upsertLocation({ location_id: "downtown", name: "Downtown" }, "test");
  await platform.locations.upsertLocation({ location_id: "airport", name: "Airport" }, "test");
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await running.close();
  await access.close();
  await platform.close();
});

async function mint(scoped: boolean) {
  const { api_key, secret } = await access.createApiKey({
    name: "caller", role: "admin", ...(scoped ? { allowed_location_ids: ["downtown"] } : {})
  }, access.rootPrincipal());
  return { id: api_key.key_id, secret };
}

async function headersFor(kind: string, secret: string): Promise<Record<string, string>> {
  const json = { "content-type": "application/json" };
  if (kind === "bearer") return { ...json, authorization: `Bearer ${secret}` };
  const response = await fetch(`${running.url}/admin/api/v1/session`, {
    method: "POST", headers: json, body: JSON.stringify({ api_key: secret })
  });
  return {
    ...json,
    cookie: response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; "),
    "x-lip-csrf": response.headers.get("x-lip-csrf-token")!
  };
}

/** The key stops being valid once it has been looked up this many times. */
function stopsAfter(lookups: number) {
  let left = lookups;
  for (const method of ["authenticate", "principalForApiKey"] as const) {
    const real = access[method].bind(access);
    vi.spyOn(access, method).mockImplementation(async (value) => left-- > 0 ? real(value) : undefined);
  }
}

const audited = () => access.snapshot().audit.filter(({ action }) => action.startsWith("admin.") || action.endsWith(".write"));

describe.each(["bearer", "session"])("one request made with a %s", (kind) => {
  it.each([0, 1, 2, 3, 4])("never shows more when its key stops after %i lookups", async (lookups) => {
    const { secret } = await mint(true);
    const headers = await headersFor(kind, secret);
    for (const path of ["/admin/api/v1/locations", "/admin/api/v1/reports/locations", "/admin/api/v1/snapshot"]) {
      vi.restoreAllMocks();
      stopsAfter(lookups);
      const response = await fetch(`${running.url}${path}`, { headers });
      expect([200, 401, 403]).toContain(response.status);
      expect(await response.text()).not.toContain("airport");
    }
  });

  it.each([1, 2, 3, 4, 5, 6])("is recorded under its key when that key stops after %i lookups", async (lookups) => {
    const { id, secret } = await mint(false);
    const headers = await headersFor(kind, secret);
    stopsAfter(lookups);
    const response = await fetch(`${running.url}/admin/api/v1/locations`, {
      method: "PUT", headers, body: JSON.stringify({ location_id: "harbor", name: "Harbor" })
    });
    const saved = platform.locations.listLocations().some(({ location_id }) => location_id === "harbor");
    expect(saved).toBe(response.status === 200);
    if (!saved) return expect(response.status).toBe(401);
    await vi.waitFor(() => expect(audited()).toHaveLength(1));
    expect(audited()[0]).toMatchObject({ actor_id: id });
  });

  it("changes nothing when the key is revoked while the body is still arriving", async () => {
    const { id, secret } = await mint(false);
    const headers = await headersFor(kind, secret);
    const lookedUp = vi.spyOn(access, kind === "bearer" ? "authenticate" : "principalForApiKey");
    const body = JSON.stringify({ location_id: "harbor", name: "Harbor" });
    const status = await new Promise<number>((resolve, reject) => {
      const sent = httpRequest(`${running.url}/admin/api/v1/locations`, {
        method: "PUT", headers: { ...headers, "content-length": body.length }
      }, (response) => { response.resume(); resolve(response.statusCode!); });
      sent.on("error", reject);
      sent.write(body.slice(0, 5));
      void vi.waitFor(() => expect(lookedUp).toHaveBeenCalled())
        .then(() => access.revokeApiKey(id, access.rootPrincipal()))
        .then(() => sent.end(body.slice(5)), reject);
    });
    expect(status).toBe(401);
    expect(platform.locations.listLocations().map(({ location_id }) => location_id)).not.toContain("harbor");
  });

  it("is answered 503 when the access list has been unreadable for too long", async () => {
    const { secret } = await mint(false);
    const headers = await headersFor(kind, secret);
    const rootHeaders = await headersFor(kind, ROOT);
    const clock = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => clock() + 31_000);
    databaseDown = true;
    const response = await fetch(`${running.url}/admin/api/v1/locations`, { headers });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "access_unavailable" });
    expect((await fetch(`${running.url}/admin/api/v1/locations`, { headers: rootHeaders })).status).toBe(200);
  });
});

it("records a platform write under a key that stops right after it", async () => {
  const { id, secret } = await mint(false);
  const headers = await headersFor("bearer", secret);
  stopsAfter(2);
  const response = await fetch(`${running.url}/platform/v1/members`, {
    method: "PUT", headers, body: JSON.stringify({ member_id: "member-example" })
  });
  if (response.status < 400) {
    await vi.waitFor(() => expect(audited()).toHaveLength(1));
    expect(audited()[0]).toMatchObject({ actor_id: id, action: "platform.write" });
  } else {
    throw new Error(`${response.status} ${await response.text()}`);
  }
});

it("shows the root key what another server changed, and still answers when the database is down", async () => {
  const other = await AccessControlService.create({ store, tenantId: "tenant-acme", tenantName: "Acme" });
  await other.createApiKey({ name: "made elsewhere", role: "viewer" }, other.rootPrincipal());
  const clock = performance.now.bind(performance);
  let ahead = 2_001;
  vi.spyOn(performance, "now").mockImplementation(() => clock() + ahead);
  const listed = async () => {
    const response = await fetch(`${running.url}/admin/api/v1/snapshot`, { headers: { authorization: `Bearer ${ROOT}` } });
    expect(response.status).toBe(200);
    return ((await response.json()) as { access_control: { api_keys: Array<{ name: string }> } })
      .access_control.api_keys.map(({ name }) => name);
  };
  expect(await listed()).toEqual(["made elsewhere"]);
  databaseDown = true;
  ahead += 60_000;
  expect(await listed()).toEqual(["made elsewhere"]);
});

it("says when a change could not be confirmed", async () => {
  const { id } = await mint(false);
  vi.spyOn(access, "revokeApiKey").mockRejectedValue(new AccessChangeUnconfirmedError());
  const response = await fetch(`${running.url}/admin/api/v1/access/api-keys/revoke`, {
    method: "POST", headers: await headersFor("bearer", ROOT), body: JSON.stringify({ key_id: id })
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "access_change_unconfirmed", detail: expect.stringMatching(/try again/) });
});
