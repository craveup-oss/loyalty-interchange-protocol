import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import { AsyncSqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import {
  SecretBox,
  SettingsError,
  SettingsService,
  createDemoPlatform,
  resolveSecretKey,
  settingsSection,
  startReferenceServer,
  type DemoPlatform,
  type RunningServer,
  type SecretKeySource,
  type SettingsState
} from "@loyalty-interchange/server";
import { makeProgram } from "../fixtures.js";

const API_KEY = "settings-http-root-key";
const PASSWORD = "example-connection-password-9876";

interface ReceiptSettings {
  enabled: boolean;
  from: string;
  tested?: string;
}

const receipts = settingsSection<ReceiptSettings>({
  id: "receipts",
  defaults: () => ({ enabled: false, from: "" }),
  validate(input, current) {
    const enabled = input["enabled"] ?? current.enabled;
    const from = input["from"] ?? current.from;
    if (typeof enabled !== "boolean" || typeof from !== "string" || (from !== "" && !from.includes("@"))) {
      throw new SettingsError("Enter a sending address like hello@example.test.");
    }
    return { ...current, enabled, from };
  },
  secrets: { api_key: { label: "API key", required: true } },
  facts: ({ values }) => ({ on: values.enabled, main: values.enabled ? `Sending from ${values.from}` : "Not sending" }),
  actions: {
    "send-test": async ({ values, save, actor }) => {
      await save({ ...values, tested: actor });
      return { sent: true };
    }
  }
});

interface Harness {
  platform: DemoPlatform;
  running: RunningServer;
  settings: SettingsService;
  url: string;
}

describe("settings admin API", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  async function start(source: SecretKeySource = { kind: "environment", key: "example-master-key-for-unit-tests-0001" }): Promise<Harness> {
    const directory = mkdtempSync(join(tmpdir(), "lip-settings-http-"));
    const databasePath = join(directory, "reference.db");
    const platform = await createDemoPlatform({ databasePath, seed: false, program: makeProgram() });
    const settings = await SettingsService.create({
      store: new AsyncSqliteStateStore<SettingsState>({ path: databasePath, key: "test:settings" }),
      secrets: new SecretBox({ source, scope: "test" }),
      sections: [receipts]
    });
    const running = await startReferenceServer(platform.engine, {
      apiKey: API_KEY,
      persistState: (state) => platform.store.save(state),
      admin: { access: platform.access, settings, storage: platform.store.status }
    });
    cleanups.push(async () => {
      await running.close();
      await settings.close();
      await platform.close();
      rmSync(directory, { recursive: true, force: true });
    });
    return { platform, running, settings, url: `${running.url}/admin/api/v1` };
  }

  async function signIn(url: string, apiKey = API_KEY): Promise<{ cookie: string; csrf: string }> {
    const login = await fetch(`${url}/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: apiKey })
    });
    expect(login.status).toBe(204);
    const setCookies = login.headers.getSetCookie();
    return {
      cookie: setCookies.map((value) => value.split(";", 1)[0]).join("; "),
      csrf: decodeURIComponent(
        setCookies
          .find((value) => value.startsWith("lip_admin_csrf="))!
          .split(";", 1)[0]!
          .slice("lip_admin_csrf=".length)
      )
    };
  }

  const json = (headers: Record<string, string>) => ({ ...headers, "content-type": "application/json" });

  it("requires sign-in to read settings", async () => {
    const { url } = await start();

    expect((await fetch(`${url}/settings`)).status).toBe(401);
    expect((await fetch(`${url}/settings/receipts`, {
      method: "PUT",
      headers: json({}),
      body: JSON.stringify({ values: { enabled: true } })
    })).status).toBe(401);
  });

  it("reads every section and saves one section with a session and CSRF token", async () => {
    const { url } = await start();
    const { cookie, csrf } = await signIn(url);

    const before = await fetch(`${url}/settings`, { headers: { cookie } });
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({
      revision: 0,
      secret_storage: { available: true },
      sections: {
        receipts: {
          values: { enabled: false, from: "" },
          secrets: { api_key: { set: false } },
          status: { tone: "off", main: "Not sending" }
        }
      }
    });

    const saved = await fetch(`${url}/settings/receipts`, {
      method: "PUT",
      headers: json({ cookie, "x-lip-csrf": csrf }),
      body: JSON.stringify({ values: { enabled: true, from: "hello@example.test" }, secrets: { api_key: PASSWORD } })
    });
    expect(saved.status).toBe(200);
    const savedText = await saved.text();
    expect(JSON.parse(savedText)).toEqual({
      revision: 1,
      section: {
        values: { enabled: true, from: "hello@example.test" },
        secrets: { api_key: { set: true, last4: "9876" } },
        status: { tone: "on", main: "Sending from hello@example.test" },
        updated_at: expect.any(String)
      }
    });

    const after = await (await fetch(`${url}/settings`, { headers: { cookie } })).text();
    const snapshot = await fetch(`${url}/snapshot`, { headers: { cookie } });
    const snapshotText = await snapshot.text();
    expect(JSON.parse(after).sections.receipts.values.from).toBe("hello@example.test");
    expect(JSON.parse(snapshotText).settings_available).toBe(true);
    for (const text of [savedText, after, snapshotText]) expect(text).not.toContain(PASSWORD);
  });

  it("refuses a session write without the CSRF token", async () => {
    const { url, settings } = await start();
    const { cookie } = await signIn(url);

    for (const [method, path] of [["PUT", "settings/receipts"], ["POST", "settings/receipts/send-test"]] as const) {
      const refused = await fetch(`${url}/${path}`, {
        method,
        headers: json({ cookie }),
        body: JSON.stringify({ values: { enabled: true } })
      });
      expect(refused.status, path).toBe(403);
      expect(await refused.json(), path).toMatchObject({ code: "csrf_failed" });
    }
    expect(settings.read<ReceiptSettings>("receipts")).toEqual({ enabled: false, from: "" });
  });

  it("lets only owners and admins change settings", async () => {
    const { url, platform, settings } = await start();
    const root = platform.access.rootPrincipal();
    const key = async (role: "admin" | "operator" | "viewer", scoped = false) =>
      (await platform.access.createApiKey({
        name: `${role} key`,
        role,
        ...(scoped ? { allowed_location_ids: ["location-42"] } : {})
      }, root)).secret;
    const put = (secret: string) => fetch(`${url}/settings/receipts`, {
      method: "PUT",
      headers: json({ authorization: `Bearer ${secret}` }),
      body: JSON.stringify({ values: { from: "hello@example.test" } })
    });

    const viewer = await key("viewer");
    expect((await fetch(`${url}/settings`, { headers: { authorization: `Bearer ${viewer}` } })).status).toBe(200);
    const scopedRead = await fetch(`${url}/settings`, {
      headers: { authorization: `Bearer ${await key("viewer", true)}` }
    });
    expect(scopedRead.status).toBe(403);
    expect(await scopedRead.json()).toMatchObject({ code: "location_scoped_forbidden" });
    for (const secret of [viewer, await key("operator"), await key("admin", true)]) {
      const refused = await put(secret);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({
        code: "forbidden",
        detail: "Only an owner or admin of the whole workspace can change settings."
      });
    }
    expect(settings.read<ReceiptSettings>("receipts").from).toBe("");

    const operator = await signIn(url, await key("operator"));
    const refusedSession = await fetch(`${url}/settings/receipts/send-test`, {
      method: "POST",
      headers: json({ cookie: operator.cookie, "x-lip-csrf": operator.csrf }),
      body: "{}"
    });
    expect(refusedSession.status).toBe(403);
    expect(await refusedSession.json()).toMatchObject({ code: "forbidden" });

    expect((await put(await key("admin"))).status).toBe(200);
    expect(settings.read<ReceiptSettings>("receipts").from).toBe("hello@example.test");
  });

  it("explains a refused value in plain words and never repeats a secret", async () => {
    const { url } = await start();
    const headers = json({ authorization: `Bearer ${API_KEY}` });

    const invalid = await fetch(`${url}/settings/receipts`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ values: { from: "not-an-address" } })
    });
    expect(invalid.status).toBe(422);
    expect(invalid.headers.get("content-type")).toContain("application/problem+json");
    expect(await invalid.json()).toMatchObject({
      code: "validation_failed",
      detail: "Enter a sending address like hello@example.test."
    });

    const tooLong = await fetch(`${url}/settings/receipts`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ secrets: { api_key: PASSWORD.repeat(200) } })
    });
    expect(tooLong.status).toBe(422);
    expect(await tooLong.text()).not.toContain(PASSWORD);
  });

  it("runs a section's action and reports unknown paths and methods", async () => {
    const { url, settings } = await start();
    const headers = json({ authorization: `Bearer ${API_KEY}` });

    const ran = await fetch(`${url}/settings/receipts/send-test`, { method: "POST", headers, body: "{}" });
    expect(ran.status).toBe(200);
    expect(await ran.json()).toMatchObject({ result: { sent: true }, section: { values: { tested: "root" } } });
    expect(settings.read<ReceiptSettings>("receipts").tested).toBe("root");

    expect((await fetch(`${url}/settings/unknown`, { method: "PUT", headers, body: "{}" })).status).toBe(404);
    expect((await fetch(`${url}/settings/receipts/unknown`, { method: "POST", headers, body: "{}" })).status).toBe(404);
    const wrongMethod = await fetch(`${url}/settings/receipts`, { method: "POST", headers, body: "{}" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("PUT");
  });

  it("says why a secret cannot be saved when the server has no secret key", async () => {
    const { url } = await start(resolveSecretKey({ env: {}, driver: "postgres" }));

    const refused = await fetch(`${url}/settings/receipts`, {
      method: "PUT",
      headers: json({ authorization: `Bearer ${API_KEY}` }),
      body: JSON.stringify({ secrets: { api_key: PASSWORD } })
    });
    const body = await refused.text();

    expect(refused.status).toBe(409);
    expect(JSON.parse(body)).toMatchObject({ code: "secret_storage_unavailable" });
    expect(body).toContain("LIP_SECRET_KEY");
    expect(body).not.toContain(PASSWORD);
  });

  it("has no settings routes on a server that was not given settings", async () => {
    const running = await startReferenceServer(new LoyaltyEngine(makeProgram()), { apiKey: API_KEY });
    cleanups.push(() => running.close());
    const headers = { authorization: `Bearer ${API_KEY}` };

    expect((await fetch(`${running.url}/admin/api/v1/settings/receipts`, {
      method: "PUT",
      headers: json(headers),
      body: "{}"
    })).status).toBe(404);
    const snapshot = await (await fetch(`${running.url}/admin/api/v1/snapshot`, { headers })).json() as Record<string, unknown>;
    expect(snapshot["settings_available"]).toBeUndefined();
  });
});
