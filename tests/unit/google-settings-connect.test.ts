import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoogleEndpoints } from "@loyalty-interchange/server";
import { googleFacts } from "../../packages/server/src/settings-google-view.js";
import { FakeGoogle } from "./google-fakes.js";
import { BACK, OWNER, PAGE, REDIRECT, googleHarness, type GoogleHarness, type Told } from "./google-settings-harness.js";
import { MemoryStore } from "./settings-fixtures.js";

type Started = { url: string; binding: string };
type Prepared = { address: { ok: boolean; uri?: string; problem?: string; fix?: string }; guide?: { steps: Array<Record<string, unknown>> } };

describe("connecting Google from Settings", () => {
  let google: FakeGoogle;
  let endpoints: GoogleEndpoints;

  beforeEach(async () => {
    google = new FakeGoogle();
    endpoints = await google.start();
  });
  afterEach(() => google.stop());

  const withClient = async (options: Parameters<typeof googleHarness>[2] = {}) => {
    const harness = await googleHarness(google, endpoints, options);
    google.redirectUris = [REDIRECT];
    await harness.run("save-client", { client_id: google.clientId });
    await harness.settings.update("google", { secrets: { client_secret: google.clientSecret } });
    return harness;
  };

  it("goes from nothing, to a client, to a connected address", async () => {
    const h = await googleHarness(google, endpoints);
    expect((await h.view()).info).toMatchObject({ state: "not_set_up", test_mode: true });
    expect((await h.view()).status.tone).toBe("off");

    await h.run("save-client", { client_id: google.clientId });
    expect((await h.view()).info["state"]).toBe("not_set_up");
    await h.settings.update("google", { secrets: { client_secret: google.clientSecret } });
    expect((await h.view()).info["state"]).toBe("ready_to_connect");

    expect(await h.connect()).toEqual({ ok: true, message: "Connected as owner@example.test." });

    const view = await h.view();
    expect(view.info).toMatchObject({ state: "connected", email: "owner@example.test", send_allowed: true });
    // The stand-in is always said out loud; with the real Google this is simply on.
    expect(view.status).toMatchObject({ tone: "attention", main: "Connected as owner@example.test", quiet: expect.stringMatching(/no real email/) });
    const snapshot = { values: await h.section.values(), secrets: { client_secret: { set: true }, refresh_token: { set: true } } };
    expect(googleFacts(snapshot, false)).toEqual({ on: true, main: "Connected as owner@example.test", quiet: "Emails to guests are not available yet" });
    expect(google.lastAuthorization!.get("scope")).toBe("openid email https://www.googleapis.com/auth/gmail.send");
  });

  it("never shows a token, code, key or secret in what the browser gets", async () => {
    const h = await googleHarness(google, endpoints);
    await h.connect();
    const text = JSON.stringify(await h.settings.view());
    for (const secret of [google.clientSecret, ...google.issuedAccessTokens, ...google.issuedRefreshTokens, "fake-code", "refresh_token", "signing_key"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("always sends the browser back to this section, whatever arrived", async () => {
    const h = await withClient();
    const { url } = await h.run<Started>("connect", { page: PAGE });
    const good = await google.consent(url) as Record<string, string>;
    expect(await h.arrive(good)).toBe(BACK);
    for (const query of [
      {}, { state: "forged", code: "x" }, { state: "https://evil.example", redirect: "https://evil.example" },
      { state: good["state"]!, error: "<b>Google says</b>" }, { state: "x".repeat(100_000), code: "y" }
    ] as Array<Record<string, string>>) expect(await h.arrive(query)).toBe(BACK);
  });

  it("answers a forged state without reading the database or asking Google", async () => {
    const h = await withClient();
    const load = vi.spyOn(h.store, "load");
    const before = { ...google.requests };
    await h.arrive({ state: "forged.state", code: "anything" });
    expect(load).not.toHaveBeenCalled();
    expect(google.requests).toEqual(before);
  });

  it("finishes only in the browser and for the person that started, and only once", async () => {
    const h = await withClient();
    const { url, binding } = await h.run<Started>("connect", { page: PAGE });
    await h.arrive(await google.consent(url) as Record<string, string>);

    for (const [input, actor] of [[{}, OWNER], [{ binding: "guessed" }, OWNER], [{ binding }, "someone-else"]] as const) {
      expect(await h.run("finish", input, actor)).toMatchObject({ ok: false, message: expect.stringMatching(/not finished in time|started somewhere else/) });
    }
    expect(google.requests.token).toBe(0);
    expect(await h.run("finish", { binding })).toMatchObject({ ok: true });
    expect(await h.run("finish", { binding })).toMatchObject({ ok: false, message: expect.stringMatching(/was already used, or was started somewhere else/) });
    expect(google.requests.token).toBe(1);
  });

  it("keeps the first answer for a state and ignores a second", async () => {
    const h = await withClient();
    const { url, binding } = await h.run<Started>("connect", { page: PAGE });
    const answer = await google.consent(url) as Record<string, string>;
    await h.arrive(answer);
    await h.arrive({ state: answer["state"]!, error: "access_denied" });
    expect(await h.run("finish", { binding })).toMatchObject({ ok: true });
  });

  it("says once what went wrong: refused, too late, client rejected, Google down", async () => {
    let now = Date.now();
    const h = await withClient({ now: () => now });
    const attempt = async (before: () => void, after: () => void = () => undefined): Promise<Told> => {
      before();
      const { url, binding } = await h.run<Started>("connect", { page: PAGE });
      await h.arrive(await google.consent(url) as Record<string, string>);
      after();
      return h.run("finish", { binding });
    };
    expect((await attempt(() => { google.denyConsent = true; })).message).toMatch(/access was not allowed/);
    google.denyConsent = false;
    expect((await attempt(() => undefined, () => { now += 11 * 60_000; })).message).toMatch(/not finished in time/);
    expect((await attempt(() => { google.tokenEndpointStatus = 503; })).message).toMatch(/could not be reached/);
    google.tokenEndpointStatus = undefined;
    await h.settings.update("google", { secrets: { client_secret: "another-wrong-example" } });
    expect((await attempt(() => undefined)).message).toMatch(/did not accept the client ID and client secret/);
    expect((await h.view()).info["state"]).toBe("ready_to_connect");
  });

  it("uses the configured address, this computer's own, or says what is missing", async () => {
    const at = async (publicUrl: string | undefined, page: unknown): Promise<Prepared> =>
      (await googleHarness(google, endpoints, publicUrl ? { publicUrl } : {})).run<Prepared>("prepare", { page });

    const local = await at(undefined, PAGE);
    expect(local.address).toEqual({ ok: true, uri: REDIRECT });
    expect(JSON.stringify(local.guide)).toContain(REDIRECT);
    expect(JSON.stringify(local.guide)).not.toMatch(/unverified|sources/);
    expect((await at(undefined, "http://localhost:4100")).address.uri).toBe("http://localhost:4100/admin/api/v1/connect/google/callback");

    const proxied = await at(undefined, "https://rewards.example.com");
    expect(proxied.address).toMatchObject({ ok: false, fix: expect.stringContaining("LIP_PUBLIC_URL") });
    expect(proxied.guide).toBeUndefined();

    expect((await at("https://rewards.example.com", "https://rewards.example.com")).address.uri)
      .toBe("https://rewards.example.com/admin/api/v1/connect/google/callback");
    const elsewhere = await at("https://rewards.example.com", PAGE);
    expect(elsewhere.address).toMatchObject({ ok: false, fix: expect.stringContaining("https://rewards.example.com/admin/") });
    expect((await at("http://192.0.2.7", "http://192.0.2.7")).address).toMatchObject({ ok: false, problem: expect.stringMatching(/made of numbers/) });
    for (const page of [undefined, 7, "nonsense", "javascript:alert(1)"]) {
      expect((await at(undefined, page)).address.ok).toBe(false);
    }
  });

  it("includes the path the server is mounted under in the redirect address", async () => {
    const callback = "/t/example-bistro/admin/api/v1/connect/google/callback";
    const open = await googleHarness(google, endpoints, { publicUrl: "https://rewards.example.com" });
    const prepared = await open.run<Prepared>("prepare", { page: "https://rewards.example.com/t/example-bistro" });
    expect(prepared.address).toEqual({ ok: true, uri: `https://rewards.example.com${callback}` });
    expect(JSON.stringify(prepared.guide)).toContain(`https://rewards.example.com${callback}`);
    const elsewhere = await open.run<Prepared>("prepare", { page: `${PAGE}/t/example-bistro` });
    expect(elsewhere.address).toMatchObject({ ok: false, fix: expect.stringContaining("https://rewards.example.com/t/example-bistro/admin/") });

    const h = await withClient();
    const { url } = await h.run<Started>("connect", { page: `${PAGE}/t/example-bistro` });
    expect(new URL(url).searchParams.get("redirect_uri")).toBe(`${PAGE}${callback}`);
    for (const path of ["/a b", "/%2e%2e/x", "/a//b", "/a?x=1", "/a#x", "/a\\b", "/a;b"]) {
      await expect(h.run("connect", { page: `${PAGE}${path}` }), path).rejects.toThrow(/Open Admin directly/);
    }
  });

  it("does not start with a bad address or without a client", async () => {
    const h = await googleHarness(google, endpoints);
    await expect(h.run("connect", { page: PAGE })).rejects.toThrow(/Add the Google client ID/);
    const ready = await withClient();
    await expect(ready.run("connect", { page: "https://rewards.example.com" })).rejects.toThrow(/LIP_PUBLIC_URL/);
  });

  it("asks Google again for a missing permission", async () => {
    const h = await googleHarness(google, endpoints);
    await h.connect();
    await h.section.change(({ values }) => ({ values: { ...values, connection: { ...values.connection!, scopes: ["openid"] } } }));
    const view = await h.view();
    expect(view.info).toMatchObject({ state: "connected", send_allowed: false });
    expect(view.status.tone).toBe("attention");
    const { url } = await h.run<Started>("connect", { page: PAGE });
    expect(new URL(url).searchParams.get("login_hint")).toBe("owner@example.test");
    expect(new URL(url).searchParams.get("scope")).not.toContain("readonly");
  });

  it("keeps the address in view when Google stops accepting the access", async () => {
    const h = await googleHarness(google, endpoints);
    await h.connect();
    google.endRefreshTokens();
    const again = await googleHarness(google, endpoints, { store: h.store });
    expect(await again.run("preview-test")).toMatchObject({ ok: false, message: expect.stringMatching(/Connect again/) });
    const view = await again.view();
    expect(view.info).toMatchObject({ state: "reconnect_needed", email: "owner@example.test" });
    expect(view.status.problem?.fix).toMatch(/Connect again/);
    expect(await again.connect()).toMatchObject({ ok: true });
    expect((await again.view()).info["state"]).toBe("connected");
  });

  it("disconnects here and at Google, and keeps what the owner typed", async () => {
    const h = await googleHarness(google, endpoints);
    await h.connect();
    await h.settings.update("google", { values: { sender_name: "Example Bistro" } });
    expect(await h.run("disconnect")).toEqual({ ok: true, message: "owner@example.test is disconnected." });
    expect(google.liveRefreshTokens()).toEqual([]);
    const view = await h.view();
    expect(view.info["state"]).toBe("ready_to_connect");
    expect(view.values).toMatchObject({ client_id: google.clientId, sender_name: "Example Bistro" });
    expect(await h.section.readSecret("refresh_token")).toEqual({ state: "missing" });
  });

  it("ends the connection, at Google too, when the client ID changes", async () => {
    const h = await googleHarness(google, endpoints);
    await h.connect();
    expect(await h.run("save-client", { client_id: google.clientId })).toMatchObject({ ok: true });
    expect((await h.view()).info["state"]).toBe("connected");

    const changed = await h.run("save-client", { client_id: "999-other.apps.googleusercontent.com" });
    expect(changed.message).toMatch(/owner@example\.test is disconnected/);
    expect(google.liveRefreshTokens()).toEqual([]);
    expect((await h.view()).info).toMatchObject({ state: "ready_to_connect" });
    expect((await h.view()).values.connection).toBeUndefined();
    await expect(h.run("save-client", { client_id: "GOCSPX-looks-like-a-secret" })).rejects.toThrow(/ends in \.apps\.googleusercontent\.com/);
  });

  describe("when the client ID changes while a first sign-in is still being finished", () => {
    const OTHER_CLIENT = "999-other.apps.googleusercontent.com";
    const answered = async (h: GoogleHarness) => {
      const { url, binding } = await h.run<Started>("connect", { page: PAGE });
      await h.arrive(await google.consent(url) as Record<string, string>);
      return binding;
    };
    const nothingKept = async (h: GoogleHarness): Promise<void> => {
      expect(await h.section.readSecret("refresh_token")).toEqual({ state: "missing" });
      expect((await h.view()).values.connection).toBeUndefined();
      expect((await h.view()).values.client_id).toBe(OTHER_CLIENT);
      expect(google.liveRefreshTokens()).toEqual([]);
    };

    it("cancels the sign-in at once and hands the new access back", async () => {
      const h = await withClient();
      const binding = await answered(h);
      const paused = google.pause("/token");
      const finishing = h.run("finish", { binding });
      await paused.reached;
      const saved = await h.run("save-client", { client_id: OTHER_CLIENT });
      paused.resume();
      expect(saved.message).not.toMatch(/disconnected/);
      expect(await finishing).toMatchObject({ ok: false, message: expect.stringMatching(/Start again/) });
      expect(google.issuedRefreshTokens).toHaveLength(1);
      await nothingKept(h);
    });

    it("cancels a sign-in that is waiting on Google's screen, without asking Google anything", async () => {
      const h = await withClient();
      const binding = await answered(h);
      await h.run("save-client", { client_id: OTHER_CLIENT });
      await h.run("save-client", { client_id: google.clientId });
      expect(await h.run("finish", { binding })).toMatchObject({ ok: false });
      expect(google.requests.token).toBe(0);
    });

    it("stores nothing when another server changes it in the very step that would store the sign-in", async () => {
      const h = await withClient();
      const other = await googleHarness(google, endpoints, { store: h.store });
      const binding = await answered(h);
      const save = h.store.save.bind(h.store);
      vi.spyOn(h.store, "save").mockImplementationOnce(async (state, revision) => {
        await other.run("save-client", { client_id: OTHER_CLIENT });
        return save(state, revision);
      });
      expect(await h.run("finish", { binding })).toMatchObject({ ok: false, message: expect.stringMatching(/Start again/) });
      expect(google.issuedRefreshTokens).toHaveLength(1);
      await nothingKept(h);
    });

    it("ends a connection another server stored just before the new client ID was", async () => {
      const h = await withClient();
      const other = await googleHarness(google, endpoints, { store: h.store });
      const binding = await answered(other);
      const save = h.store.save.bind(h.store);
      vi.spyOn(h.store, "save").mockImplementationOnce(async (state, revision) => {
        expect(await other.run("finish", { binding })).toMatchObject({ ok: true });
        return save(state, revision);
      });
      expect((await h.run("save-client", { client_id: OTHER_CLIENT })).message).toMatch(/owner@example\.test is disconnected/);
      await nothingKept(h);
    });
  });

  it("keeps a sign-in when only the client secret changes meanwhile, and works once the right one is there", async () => {
    let now = Date.now();
    const h = await withClient({ now: () => now });
    const { url, binding } = await h.run<Started>("connect", { page: PAGE });
    await h.arrive(await google.consent(url) as Record<string, string>);
    const paused = google.pause("/token");
    const finishing = h.run("finish", { binding });
    await paused.reached;
    await h.settings.update("google", { secrets: { client_secret: null } });
    paused.resume();
    expect(await finishing).toMatchObject({ ok: true });
    expect((await h.view()).info["state"]).toBe("client_secret_needed");
    now += 2 * 60 * 60_000;
    await h.settings.update("google", { secrets: { client_secret: "another-wrong-example" } });
    expect(await h.run("preview-test")).toMatchObject({ ok: false, message: expect.stringMatching(/did not accept the client ID and client secret/) });
    await h.settings.update("google", { secrets: { client_secret: google.clientSecret } });
    expect(await h.run("preview-test")).toMatchObject({ ok: true });
  });

  it("keeps another server's new connection when Google refuses the one this server still held", async () => {
    let now = Date.now();
    const h = await googleHarness(google, endpoints, { now: () => now });
    await h.connect();
    const other = await googleHarness(google, endpoints, { store: h.store, now: () => now });
    now += 2 * 60 * 60_000;
    google.endRefreshTokens();
    const paused = google.pause("/token");
    const looking = h.run("preview-test");
    await paused.reached;
    expect(await other.connect()).toMatchObject({ ok: true });
    paused.resume();
    expect(await looking).toMatchObject({ ok: false });
    expect((await h.view()).info["state"]).toBe("connected");
    expect(await h.section.readSecret("refresh_token")).toEqual({ state: "saved", value: google.issuedRefreshTokens.at(-1) });
    expect(await h.run("preview-test")).toMatchObject({ ok: true });
  });

  it("keeps an owner's save and a connection made at the same moment", async () => {
    const h = await withClient();
    const { url, binding } = await h.run<Started>("connect", { page: PAGE });
    await h.arrive(await google.consent(url) as Record<string, string>);
    const other = await googleHarness(google, endpoints, { store: h.store });
    await Promise.all([
      h.run("finish", { binding }),
      other.settings.update("google", { values: { sender_name: "Example Bistro" } }),
      h.settings.update("google", { values: { daily_limit: 40 } })
    ]);
    const view = await h.view();
    expect(view.values).toMatchObject({ sender_name: "Example Bistro", daily_limit: 40, connection: { email: "owner@example.test" } });
    expect(view.info["state"]).toBe("connected");
  });

  it("two servers making the signing key at once end with one, and both use it", async () => {
    const store = new MemoryStore();
    const one = await withClient({ store });
    const two = await googleHarness(google, endpoints, { store });
    const [first, second] = await Promise.all([one.run<Started>("connect", { page: PAGE }), two.run<Started>("connect", { page: PAGE })]);
    const key = await one.section.readSecret("signing_key");
    expect(key).toMatchObject({ state: "saved" });
    await one.arrive(await google.consent(first.url) as Record<string, string>);
    await two.arrive(await google.consent(second.url) as Record<string, string>);
    expect(await one.run("finish", { binding: first.binding })).toMatchObject({ ok: true });
    expect(await two.run("finish", { binding: second.binding })).toMatchObject({ ok: true });
    expect(await two.section.readSecret("signing_key")).toEqual(key);
  });
});
