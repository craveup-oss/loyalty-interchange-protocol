import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDemoPlatform, startReferenceServer, type GoogleEndpoints } from "@loyalty-interchange/server";
import { AsyncSqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import { SettingsService, type SettingsState } from "@loyalty-interchange/server";
import { googleSettingsSection } from "../../packages/server/src/settings-google.js";
import { makeProgram } from "../fixtures.js";
import { FakeGoogle } from "./google-fakes.js";
import { BACK, CALLBACK_PATH, context } from "./google-settings-harness.js";
import { box } from "./settings-fixtures.js";
import { API_KEY, json, signIn, type Cleanups } from "./settings-http-fixtures.js";

describe("the Google section over HTTP", () => {
  const cleanups: Cleanups = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  async function start(publicUrl?: string, mountPath?: string) {
    const google = new FakeGoogle();
    const endpoints: GoogleEndpoints = await google.start();
    const directory = mkdtempSync(join(tmpdir(), "lip-google-http-"));
    const databasePath = join(directory, "reference.db");
    const platform = await createDemoPlatform({ databasePath, seed: false, program: makeProgram() });
    const settings = await SettingsService.create({
      store: new AsyncSqliteStateStore<SettingsState>({ path: databasePath, key: "test:settings" }),
      secrets: box(),
      sections: [googleSettingsSection(context(publicUrl), { endpoints })!]
    });
    const logs: string[] = [];
    const running = await startReferenceServer(platform.engine, {
      apiKey: API_KEY,
      ...(mountPath ? { mountPath } : {}),
      persistState: (state) => platform.store.save(state),
      requestLogger: (entry) => logs.push(JSON.stringify(entry)),
      admin: { access: platform.access, settings, storage: platform.store.status }
    });
    cleanups.push(async () => {
      await running.close();
      await settings.close();
      await platform.close();
      await google.stop();
      rmSync(directory, { recursive: true, force: true });
    });
    return { google, platform, running, logs, url: `${running.url}/admin/api/v1` };
  }

  it("connects through a callback that arrives without the Admin session, and logs nothing secret", async () => {
    const { google, running, logs, url } = await start();
    google.redirectUris = [`${running.url}${CALLBACK_PATH}`];
    const { cookie, csrf } = await signIn(url);
    const headers = json({ cookie, "x-lip-csrf": csrf });
    const post = async (action: string, body: object) =>
      (await (await fetch(`${url}/settings/google/${action}`, { method: "POST", headers, body: JSON.stringify(body) })).json()) as { result: Record<string, string> };
    await post("save-client", { client_id: google.clientId });
    await fetch(`${url}/settings/google`, { method: "PUT", headers, body: JSON.stringify({ secrets: { client_secret: google.clientSecret } }) });
    const { result: started } = await post("connect", { page: running.url });
    const answer = await google.consent(started["url"]!) as Record<string, string>;

    const back = await fetch(`${running.url}${CALLBACK_PATH}?${new URLSearchParams(answer)}`, { redirect: "manual" });
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe(BACK);
    expect(back.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await back.text()).toBe("");

    expect((await post("finish", { binding: started["binding"]! })).result).toMatchObject({ ok: true });
    for (const secret of [answer["code"]!, answer["state"]!, started["binding"]!, ...google.issuedRefreshTokens, ...google.issuedAccessTokens]) {
      expect(logs.join("\n")).not.toContain(secret);
    }
  });

  it("comes back under the path the server is mounted at, with the prefix once", async () => {
    const { google, running, url } = await start(undefined, "/t/example-bistro");
    const { cookie, csrf } = await signIn(url);
    const post = async (action: string, body: object) =>
      (await (await fetch(`${url}/settings/google/${action}`, { method: "POST", headers: json({ cookie, "x-lip-csrf": csrf }), body: JSON.stringify(body) })).json()) as { result: Record<string, string> };
    google.redirectUris = [`${running.url}/t/example-bistro${CALLBACK_PATH}`];
    await post("save-client", { client_id: google.clientId });
    await fetch(`${url}/settings/google`, { method: "PUT", headers: json({ cookie, "x-lip-csrf": csrf }), body: JSON.stringify({ secrets: { client_secret: google.clientSecret } }) });
    const { result: started } = await post("connect", { page: `${running.url}/t/example-bistro` });
    const answer = await google.consent(started["url"]!) as Record<string, string>;
    // Whatever is mounted in front takes the prefix off before the server sees the request.
    const back = await fetch(`${running.url}${CALLBACK_PATH}?${new URLSearchParams(answer)}`, { redirect: "manual" });
    expect(back.headers.get("location")).toBe(`/t/example-bistro${BACK}`);
    expect((await post("finish", { binding: started["binding"]! })).result).toMatchObject({ ok: true });
  });

  it("answers with a sentence, not a server error, when the connected address cannot be sent from", async () => {
    const { google, running, url } = await start();
    google.accountEmail = "\u00f6wner@example.test";
    google.redirectUris = [`${running.url}${CALLBACK_PATH}`];
    const headers = json({ authorization: `Bearer ${API_KEY}` });
    const post = async (action: string, body: object) => {
      const response = await fetch(`${url}/settings/google/${action}`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: response.status, ...await response.json() as { result: Record<string, string> } };
    };
    await post("save-client", { client_id: google.clientId });
    await fetch(`${url}/settings/google`, { method: "PUT", headers, body: JSON.stringify({ secrets: { client_secret: google.clientSecret } }) });
    const { result: started } = await post("connect", { page: running.url });
    await fetch(`${running.url}${CALLBACK_PATH}?${new URLSearchParams(await google.consent(started["url"]!) as Record<string, string>)}`, { redirect: "manual" });
    expect((await post("finish", { binding: started["binding"]! })).result).toMatchObject({ ok: true });
    const shown = await post("preview-test", {});
    expect(shown).toMatchObject({ status: 200, result: { ok: false, message: expect.stringMatching(/nothing was sent/i) } });
  });

  it("lets only an owner or admin press anything, and needs the CSRF token", async () => {
    const { platform, url } = await start();
    const { secret: key } = await platform.access.createApiKey({ name: "Viewer", role: "viewer" }, platform.access.rootPrincipal());
    for (const action of ["prepare", "save-client", "connect", "finish", "disconnect", "preview-test", "send-test"]) {
      const refused = await fetch(`${url}/settings/google/${action}`, { method: "POST", headers: json({ authorization: `Bearer ${key}` }), body: "{}" });
      expect([action, refused.status]).toEqual([action, 403]);
    }
    const { cookie } = await signIn(url);
    const noToken = await fetch(`${url}/settings/google/connect`, { method: "POST", headers: json({ cookie }), body: "{}" });
    expect(noToken.status).toBe(403);
  });

  it("does not believe a request header about its own address", async () => {
    const { url } = await start();
    const answer = await fetch(`${url}/settings/google/prepare`, {
      method: "POST",
      headers: json({ authorization: `Bearer ${API_KEY}`, "x-forwarded-host": "rewards.example.com", "x-forwarded-proto": "https", origin: "https://rewards.example.com" }),
      body: JSON.stringify({ page: "https://rewards.example.com" })
    });
    const { result } = await answer.json() as { result: { address: { ok: boolean } } };
    expect(result.address.ok).toBe(false);
  });
});
