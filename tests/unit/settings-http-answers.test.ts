import { afterEach, describe, expect, it } from "vitest";
import { aboutSection } from "@loyalty-interchange/server";
import { MemoryStore, PASSWORD } from "./settings-fixtures.js";
import { API_KEY, json, startSettingsServer, type Cleanups } from "./settings-http-fixtures.js";

const unreachable = (async () => { throw new Error("offline"); }) as typeof fetch;

describe("settings admin API answers", () => {
  const cleanups: Cleanups = [];
  const headers = json({ authorization: `Bearer ${API_KEY}` });

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it("answers every write with the revision after that write", async () => {
    const { url, settings } = await startSettingsServer(cleanups, {
      more: [aboutSection({
        version: "0.3.2",
        storage: { driver: "sqlite", persistent: true },
        telemetry: () => ({ enabled: false }),
        fetchImpl: unreachable
      })]
    });

    const opened = await (await fetch(`${url}/settings/about/opened`, { method: "POST", headers, body: "{}" })).json();
    expect(opened).toMatchObject({ revision: 1, result: { first: true } });
    expect(settings.currentRevision()).toBe(1);

    const saved = await (await fetch(`${url}/settings/receipts`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ values: { from: "hello@example.test" } })
    })).json();
    expect(saved).toMatchObject({ revision: 2, section: { values: { from: "hello@example.test" } } });

    const ran = await (await fetch(`${url}/settings/receipts/send-test`, { method: "POST", headers, body: "{}" })).json();
    expect(ran).toMatchObject({ revision: 3, section: { values: { tested: "root" } } });
    expect(await (await fetch(`${url}/settings`, { headers })).json()).toMatchObject({ revision: 3 });
  });

  it("answers 409 in plain words when another server keeps saving first", async () => {
    const store = new MemoryStore();
    const { url } = await startSettingsServer(cleanups, { store });
    store.conflicts = Number.POSITIVE_INFINITY;

    const refused = await fetch(`${url}/settings/receipts`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ values: { from: "hello@example.test" } })
    });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "settings_conflict",
      detail: "Settings were changed somewhere else. Try again."
    });
  });

  it("shows the last characters of a secret only to sign-ins that may change settings", async () => {
    const { url, platform } = await startSettingsServer(cleanups);
    const root = platform.access.rootPrincipal();
    const read = async (secret: string): Promise<string> =>
      (await fetch(`${url}/settings`, { headers: { authorization: `Bearer ${secret}` } })).text();
    await fetch(`${url}/settings/receipts`, { method: "PUT", headers, body: JSON.stringify({ secrets: { api_key: PASSWORD } }) });

    const owner = await read(API_KEY);
    expect(JSON.parse(owner).sections.receipts.secrets).toEqual({ api_key: { set: true, last4: "9876" } });

    for (const role of ["viewer", "operator", "developer"] as const) {
      const body = await read((await platform.access.createApiKey({ name: `${role} key`, role }, root)).secret);
      expect(JSON.parse(body)).toMatchObject({ can_edit: false });
      expect(JSON.parse(body).sections.receipts.secrets).toEqual({ api_key: { set: true } });
      expect(body).not.toContain("9876");
    }
  });
});
