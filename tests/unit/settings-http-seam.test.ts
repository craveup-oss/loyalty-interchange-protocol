import { afterEach, describe, expect, it } from "vitest";
import { GoogleConnectorError, SettingsError, settingsSection } from "@loyalty-interchange/server";
import { AiError } from "../../packages/server/src/ai/errors.js";
import { API_KEY, json, startSettingsServer, type Cleanups } from "./settings-http-fixtures.js";

const CALLBACK = "/admin/api/v1/google/callback";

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
      if (query.get("code") === "explode") throw new Error("unexpected");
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

    const broken = await fetch(`${running.url}${CALLBACK}?state=signed-state&code=explode`);
    expect(broken.status).toBe(500);
    expect(await broken.text()).not.toContain("unexpected");
  });

  it("refuses an internal secret sent through the Settings API", async () => {
    const { url } = await start();

    const planted = await fetch(`${url}/settings/link`, { method: "PUT", headers, body: JSON.stringify({ secrets: { refresh_token: "planted-by-the-browser-0000" } }) });

    expect(planted.status).toBe(422);
    expect(await planted.json()).toMatchObject({ detail: "That value cannot be saved here." });
  });
});
