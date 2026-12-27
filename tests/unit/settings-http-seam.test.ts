import { afterEach, describe, expect, it } from "vitest";
import { GoogleConnectorError, SettingsError, settingsSection } from "@loyalty-interchange/server";
import { AiError } from "../../packages/server/src/ai/errors.js";
import { API_KEY, json, startSettingsServer, type Cleanups } from "./settings-http-fixtures.js";

const CALLBACK = "/admin/api/v1/connect/link/callback";

interface LinkSettings {
  client_id?: string;
  connected?: string;
}

const link = settingsSection<LinkSettings>({
  id: "link",
  defaults: () => ({}),
  validate(input, current) {
    if (input["client_id"] === "refused") throw new GoogleConnectorError("client_rejected", "Google did not accept the client ID.", 422);
    return { ...current, ...input };
  },
  secrets: { refresh_token: { label: "Google connection", internal: true } },
  facts: ({ values }) => ({ on: values.connected !== undefined, main: values.connected ?? "Not connected" }),
  actions: {
    fail: async ({ input }) => {
      if (input["as"] === "google") throw new GoogleConnectorError("reconnect_needed", "Connect Google again.");
      if (input["as"] === "ai") throw new AiError("wrong_key");
      if (input["as"] === "settings") throw new SettingsError("Not like that.", "not_like_that", 409);
      throw Object.assign(new Error("the database password is hunter-two"), { code: "leaky", status: 418 });
    }
  },
  routes: [{
    method: "GET",
    path: CALLBACK,
    async handle({ query, store }) {
      if (query.get("state") !== "signed-state") return { status: 400, html: "<!doctype html><title>Not connected</title><p>This link has expired.</p>" };
      if (query.get("code") === "explode") throw new Error("unexpected: the database password is hunter-two");
      if (query.get("code") === "refused") throw new GoogleConnectorError("authorization_denied", "Google was not given permission. Connect again and allow it.");
      if (query.get("code") === "away") return { redirect: query.get("to") ?? "" };
      if (query.get("code") === "odd") throw Object.assign(new SettingsError("Not now.", "not_now", 409), { status: Number(query.get("status")) });
      if (query.get("code") === "odd-page") return { status: Number(query.get("status")), html: "<!doctype html><p>Odd.</p>" };
      await store.change(({ values }) => ({
        values: { ...values, connected: "owner@example.test" },
        secrets: { refresh_token: `token-for-${query.get("code")}` }
      }));
      return { redirect: "/admin/?section=link" };
    }
  }]
});

describe("what sections add to the server", () => {
  const cleanups: Cleanups = [];
  const headers = json({ authorization: `Bearer ${API_KEY}` });
  const start = () => startSettingsServer(cleanups, { more: [link] });
  const fail = async (url: string, as: string): Promise<{ status: number; text: string }> => {
    const answer = await fetch(`${url}/settings/link/fail`, { method: "POST", headers, body: JSON.stringify({ as }) });
    return { status: answer.status, text: await answer.text() };
  };

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it("gives the owner a connector's own sentence, code and status from an action", async () => {
    const { url } = await start();

    const google = await fail(url, "google");
    expect(google.status).toBe(409);
    expect(JSON.parse(google.text)).toMatchObject({ code: "google_reconnect_needed", detail: "Connect Google again." });

    const ai = await fail(url, "ai");
    expect(ai.status).toBe(502);
    expect(JSON.parse(ai.text)).toMatchObject({
      code: "ai_wrong_key",
      detail: "The AI service did not accept the API key. Check the key in Settings."
    });
    expect(JSON.parse((await fail(url, "settings")).text)).toMatchObject({ code: "not_like_that", status: 409 });
  });

  it("gives the same from a save", async () => {
    const { url } = await start();

    const refused = await fetch(`${url}/settings/link`, { method: "PUT", headers, body: JSON.stringify({ values: { client_id: "refused" } }) });

    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ code: "google_client_rejected", detail: "Google did not accept the client ID." });
  });

  it("keeps anything unexpected generic, whatever code and status it carries", async () => {
    const { url } = await start();

    const unexpected = await fail(url, "other");

    expect(unexpected.status).toBe(500);
    expect(JSON.parse(unexpected.text)).toMatchObject({ code: "internal_error" });
    expect(unexpected.text).not.toContain("hunter");
    expect(unexpected.text).not.toContain("leaky");
  });

  it("answers a section's own route for a browser that is not signed in", async () => {
    const { url, running, settings } = await start();

    const back = await fetch(`${running.url}${CALLBACK}?state=signed-state&code=abc`, { redirect: "manual" });

    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe("/admin/?section=link");
    expect(back.headers.get("cache-control")).toBe("no-store");
    expect(back.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await settings.section<LinkSettings>("link").readSecret("refresh_token")).toEqual({ state: "saved", value: "token-for-abc" });
    const view = await (await fetch(`${url}/settings`, { headers })).text();
    expect(JSON.parse(view).sections.link.values).toEqual({ connected: "owner@example.test" });
    expect(view).not.toContain("refresh_token");
    expect(view).not.toContain("token-for-abc");
  });

  it("serves the route's own page, and knows its method", async () => {
    const { running } = await start();

    const expired = await fetch(`${running.url}${CALLBACK}?state=forged`);
    expect(expired.status).toBe(400);
    expect(expired.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(expired.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await expired.text()).toContain("This link has expired.");

    const wrongMethod = await fetch(`${running.url}${CALLBACK}`, { method: "POST", headers, body: "{}" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET");

  });

  it("refuses an internal secret sent through the Settings API", async () => {
    const { url } = await start();

    const planted = await fetch(`${url}/settings/link`, { method: "PUT", headers, body: JSON.stringify({ secrets: { refresh_token: "planted-by-the-browser-0000" } }) });

    expect(planted.status).toBe(422);
    expect(await planted.json()).toMatchObject({ detail: "That value cannot be saved here." });
  });

  it("turns whatever a route throws into a plain page with a way back, never an API error", async () => {
    const { running } = await start();
    const page = async (code: string) => {
      const answer = await fetch(`${running.url}${CALLBACK}?state=signed-state&code=${code}`, { redirect: "manual" });
      return { status: answer.status, type: answer.headers.get("content-type"), csp: answer.headers.get("content-security-policy"), cache: answer.headers.get("cache-control"), text: await answer.text() };
    };

    const refused = await page("refused");
    expect(refused).toMatchObject({ status: 409, type: "text/html; charset=utf-8", cache: "no-store" });
    expect(refused.csp).toContain("default-src 'none'");
    expect(refused.text).toContain("Google was not given permission. Connect again and allow it.");
    expect(refused.text).toContain('href="/admin/?section=link"');

    const broken = await page("explode");
    expect(broken).toMatchObject({ status: 500, type: "text/html; charset=utf-8" });
    expect(broken.text).toContain("Something went wrong on this server.");
    expect(broken.text).toContain('href="/admin/?section=link"');
    expect(broken.text).not.toMatch(/hunter|unexpected|internal_error|signed-state/);
  });

  it("refuses to send the browser anywhere but a page of this server", async () => {
    const { running } = await start();
    const away = (to: string) => fetch(`${running.url}${CALLBACK}?state=signed-state&code=away&to=${encodeURIComponent(to)}`, { redirect: "manual" });

    for (const to of ["/\t/evil.example.test/x", "//evil.example.test", "/\\evil.example.test", "/admin\\evil", "https://evil.example.test/", "/admin/\r\nset-cookie: a=b", "/admin/\u0000", "/admin/\u007f", "admin/", ""]) {
      const answer = await away(to);
      expect([to, answer.status]).toEqual([to, 500]);
      expect(answer.headers.get("location")).toBeNull();
      expect(await answer.text()).toContain('href="/admin/?section=link"');
    }
    const stays = await away("/admin/?section=link&connected=1");
    expect(stays.status).toBe(303);
    expect(stays.headers.get("location")).toBe("/admin/?section=link&connected=1");
  });

  it("still gives the page when an error or a route carries a status no browser knows", async () => {
    const { running } = await start();

    for (const status of ["99", "1000", "200", "302", "409.5", "NaN"]) {
      const thrown = await fetch(`${running.url}${CALLBACK}?state=signed-state&code=odd&status=${status}`, { redirect: "manual" });
      expect([status, thrown.status]).toEqual([status, 500]);
      expect(await thrown.text()).toContain("Not now.");
    }
    for (const status of ["99", "1000", "NaN"]) {
      const returned = await fetch(`${running.url}${CALLBACK}?state=signed-state&code=odd-page&status=${status}`, { redirect: "manual" });
      expect([status, returned.status]).toEqual([status, 500]);
      expect(await returned.text()).toContain("Something went wrong on this server.");
    }
  });

  it("links back to Settings under the address the server is mounted at", async () => {
    const { running } = await startSettingsServer(cleanups, { more: [link], server: { mountPath: "/t/example-bistro/" } });

    const broken = await fetch(`${running.url}${CALLBACK}?state=signed-state&code=explode`);

    expect(await broken.text()).toContain('href="/t/example-bistro/admin/?section=link"');
  });

  it("gives a section's routes a budget of their own, with a page to read when it is spent", async () => {
    const logged: Array<{ path: string; status: number }> = [];
    const handled: string[] = [];
    const counted = settingsSection<Record<string, never>>({
      id: "counted",
      defaults: () => ({}),
      validate: (_input, current) => current,
      facts: () => ({ on: false, main: "Off" }),
      routes: [{ method: "GET", path: "/admin/api/v1/connect/counted/callback", handle: async ({ query }) => { handled.push(query.get("code") ?? ""); return { redirect: "/admin/" }; } }]
    });
    const { running, url } = await startSettingsServer(cleanups, {
      more: [counted],
      server: { mountPath: "/t/example-bistro", rateLimit: { maxRequests: 3, windowMs: 60_000 }, requestLogger: (entry) => { logged.push(entry); } }
    });

    const answers: Response[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      answers.push(await fetch(`${running.url}/admin/api/v1/connect/counted/callback?code=one-time-code-${attempt}`, { redirect: "manual" }));
    }
    const refused = answers[5]!;
    const page = await refused.text();

    expect(answers.map(({ status }) => status)).toEqual([303, 303, 303, 429, 429, 429]);
    expect(handled).toHaveLength(3);
    expect(refused.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(refused.headers.get("cache-control")).toBe("no-store");
    expect(page).toContain("Too many tries in a short time. Wait a minute, then try again from Settings.");
    expect(page).toContain('href="/t/example-bistro/admin/?section=counted"');
    expect(logged.map(({ path }) => path)).toEqual(Array.from({ length: 6 }, () => "/admin/api/v1/connect/counted/callback"));
    expect(JSON.stringify(logged)).not.toContain("one-time-code");

    const signedIn = await fetch(`${url}/settings`, { headers });
    expect(signedIn.status).toBe(200);
    for (let attempt = 0; attempt < 3; attempt += 1) await fetch(`${running.url}/lip/v1/capabilities`, { headers });
    const spent = await fetch(`${running.url}/lip/v1/capabilities`, { headers });
    expect(spent.status).toBe(429);
    expect(spent.headers.get("content-type")).toContain("json");
  });

  it("keeps the two budgets apart in both directions", async () => {
    const serve = () => startSettingsServer(cleanups, { more: [link], server: { rateLimit: { maxRequests: 2, windowMs: 60_000 } } });
    const callback = (base: string) => fetch(`${base}${CALLBACK}?state=forged`).then(({ status }) => status);
    const api = (base: string) => fetch(`${base}/lip/v1/capabilities`, { headers }).then(({ status }) => status);

    const first = (await serve()).running.url;
    expect([await callback(first), await callback(first), await callback(first)]).toEqual([400, 400, 429]);
    expect([await api(first), await api(first), await api(first)]).toEqual([200, 200, 429]);

    const second = (await serve()).running.url;
    expect([await api(second), await api(second), await api(second)]).toEqual([200, 200, 429]);
    expect([await callback(second), await callback(second), await callback(second)]).toEqual([400, 400, 429]);
  });

  it("sends the browser back under the address the server is mounted at", async () => {
    const { running } = await startSettingsServer(cleanups, { more: [link], server: { mountPath: "/t/example-bistro/" } });
    const away = (to: string) => fetch(`${running.url}${CALLBACK}?state=signed-state&code=away&to=${encodeURIComponent(to)}`, { redirect: "manual" });

    const back = await fetch(`${running.url}${CALLBACK}?state=signed-state&code=abc`, { redirect: "manual" });
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe("/t/example-bistro/admin/?section=link");

    for (const to of ["//evil.example.test", "/\t/evil.example.test", "https://evil.example.test/", ""]) {
      const answer = await away(to);
      expect([to, answer.status, answer.headers.get("location")]).toEqual([to, 500, null]);
    }
  });

  it("refuses to start mounted at anything but a plain path of this server", async () => {
    for (const mountPath of ["//evil.example.test", "javascript:alert(1)", "https://evil.example.test", "/t/\texample", "/t/\u0000", "/t\\example", "t/example", "/t/../admin", "/t//example", "/t/example?x=1", "/t/example#x", "/t/ex ample"]) {
      await expect(startSettingsServer(cleanups, { more: [link], server: { mountPath } }))
        .rejects.toThrowError("mountPath must be a plain path on this server, such as /t/example");
    }
    for (const mountPath of ["", "/", "/t/example-bistro", "/t/example_bistro.1/"]) {
      await expect(startSettingsServer(cleanups, { more: [link], server: { mountPath } })).resolves.toBeDefined();
    }
  });
});
