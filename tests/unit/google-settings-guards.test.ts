import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GOOGLE_TEST_ACKNOWLEDGEMENT, createDemoPlatform, type GoogleEndpoints } from "@loyalty-interchange/server";
import { googleSettingsSection } from "../../packages/server/src/settings-google.js";
import { GOOGLE_UNREADABLE } from "../../packages/server/src/settings-google-stores.js";
import { makeProgram } from "../fixtures.js";
import { FakeGoogle } from "./google-fakes.js";
import { PAGE, REDIRECT, context, googleHarness } from "./google-settings-harness.js";
import { OTHER_MASTER, box } from "./settings-fixtures.js";

describe("what an owner's save may change in the Google section", () => {
  let google: FakeGoogle;
  let endpoints: GoogleEndpoints;
  beforeEach(async () => {
    google = new FakeGoogle();
    endpoints = await google.start();
  });
  afterEach(() => google.stop());

  it("refuses the connection, the client ID, the test record and the server's own secrets", async () => {
    const h = await googleHarness(google, endpoints);
    await h.connect();
    const before = structuredClone(h.store.current);
    for (const values of [
      { connection: { email: "someone@example.test", scopes: [], connected_at: "x", state: "connected" } },
      { client_id: "999-other.apps.googleusercontent.com" }, { tests: [] }, { spacing_seconds: 1 }, { anything: 1 }
    ]) await expect(h.settings.update("google", { values })).rejects.toMatchObject({ status: 422 });
    for (const secrets of [{ refresh_token: "planted" }, { signing_key: "planted" }, { refresh_token: null }]) {
      await expect(h.settings.update("google", { secrets })).rejects.toMatchObject({ status: 422 });
    }
    expect(h.store.current).toEqual(before);
  });

  it("checks each field and says what is wrong", async () => {
    const h = await googleHarness(google, endpoints);
    const save = (values: Record<string, unknown>) => h.settings.update("google", { values });
    await save({ sender_name: "  Example Bistro ", postal_address: "1 Example Street, Exampletown", public_url: "https://rewards.example.com/", daily_limit: 250 });
    expect((await h.view()).values).toEqual({
      sender_name: "Example Bistro", postal_address: "1 Example Street, Exampletown", public_url: "https://rewards.example.com", daily_limit: 250
    });
    await expect(save({ sender_name: "a\nb" })).rejects.toThrow(/one line/);
    await expect(save({ sender_name: "a".repeat(101) })).rejects.toThrow(/100 characters/);
    await expect(save({ postal_address: 5 })).rejects.toThrow();
    await expect(save({ public_url: "http://rewards.example.com" })).rejects.toThrow(/https:\/\//);
    for (const daily_limit of [0, 2001, 1.5, "10"]) await expect(save({ daily_limit })).rejects.toThrow(/between 1 and 2,000/);
    await save({ sender_name: "", postal_address: "", public_url: "", daily_limit: null });
    expect((await h.view()).values).toEqual({});
  });

  it("needs the client secret again when it is removed, and keeps the address in view", async () => {
    const h = await googleHarness(google, endpoints);
    await h.connect();
    await h.settings.update("google", { secrets: { client_secret: null } });
    const view = await h.view();
    expect(view.info).toMatchObject({ state: "client_secret_needed", email: "owner@example.test" });
    expect(view.status).toMatchObject({ tone: "attention", main: "The client secret is missing" });
  });
});

describe("a saved connection the server can no longer read", () => {
  let google: FakeGoogle;
  let endpoints: GoogleEndpoints;
  beforeEach(async () => {
    google = new FakeGoogle();
    endpoints = await google.start();
  });
  afterEach(() => google.stop());

  it("is reported, never replaced, and can be cleared only on purpose", async () => {
    const first = await googleHarness(google, endpoints);
    await first.connect();
    const h = await googleHarness(google, endpoints, { store: first.store, secrets: box(OTHER_MASTER) });
    await h.settings.update("google", { secrets: { client_secret: google.clientSecret } });
    const sealed = () => {
      const { refresh_token, signing_key } = h.store.current!.state.sections["google"]!.secrets!;
      return structuredClone({ refresh_token, signing_key });
    };
    const before = sealed();

    const view = await h.view();
    expect(view.info).toMatchObject({ state: "unreadable", email: "owner@example.test" });
    expect(view.status.problem?.fix).toMatch(/secret key.*Start again/s);
    await expect(h.run("connect", { page: PAGE })).rejects.toThrow(/Start again/);
    expect(await h.run("preview-test")).toMatchObject({ ok: false, message: expect.stringMatching(/Start again/) });
    await expect(h.run("disconnect")).rejects.toThrow(/Start again/);
    expect(sealed()).toEqual(before);

    const cleared = await h.run("disconnect", { start_again: true });
    expect(cleared).toMatchObject({ ok: true, message: expect.stringMatching(/Linked apps/) });
    expect((await h.view()).info["state"]).toBe("ready_to_connect");
    expect(await h.connect()).toMatchObject({ ok: true });
  });

  it("asks for the earlier secret key before anything is entered again", async () => {
    const first = await googleHarness(google, endpoints);
    await first.connect();
    const h = await googleHarness(google, endpoints, { store: first.store, secrets: box(OTHER_MASTER) });
    expect((await h.view()).status.problem).toMatchObject({ fix: expect.stringMatching(/^Put the earlier secret key back/) });
  });

  it("gives one instruction that works when the secret key was lost before any account was connected", async () => {
    const first = await googleHarness(google, endpoints);
    google.redirectUris = [REDIRECT];
    await first.run("save-client", { client_id: google.clientId });
    await first.settings.update("google", { secrets: { client_secret: google.clientSecret } });
    await first.run("connect", { page: PAGE });
    const h = await googleHarness(google, endpoints, { store: first.store, secrets: box(OTHER_MASTER) });
    const lost = await h.view();
    expect(lost.info["state"]).toBe("unreadable");
    expect(lost.status.problem?.fix).toBe(GOOGLE_UNREADABLE.fix);
    // Entering the client secret first does not change what is asked for.
    await h.settings.update("google", { secrets: { client_secret: google.clientSecret } });
    expect((await h.view()).status.problem?.fix).toBe(GOOGLE_UNREADABLE.fix);

    expect(await h.run("disconnect", { start_again: true })).toMatchObject({ ok: true });
    expect((await h.view()).status).toEqual({ tone: "off", main: "Ready to connect" });
    expect(await h.connect()).toMatchObject({ ok: true });
  });

  it("refuses a new client ID and a new sign-in while only the connection is unreadable, and changes nothing", async () => {
    const h = await googleHarness(google, endpoints);
    await h.connect();
    const other = await googleHarness(google, endpoints, { secrets: box(OTHER_MASTER) });
    await other.connect();
    h.store.current!.state.sections["google"]!.secrets!["refresh_token"] =
      other.store.current!.state.sections["google"]!.secrets!["refresh_token"]!;
    h.store.current!.revision += 1;
    const before = structuredClone(h.store.current);
    const refusal = { status: 409, code: "google_unreadable", message: expect.stringMatching(/Start again/) };
    await expect(h.run("connect", { page: PAGE })).rejects.toMatchObject(refusal);
    await expect(h.run("save-client", { client_id: "999-other.apps.googleusercontent.com" })).rejects.toMatchObject(refusal);
    expect(h.store.current).toEqual(before);
  });

  it("asks for the client secret, not the connection, when both are gone", async () => {
    const h = await googleHarness(google, endpoints);
    await h.connect();
    await h.section.change(() => ({ secrets: { client_secret: null, refresh_token: null } }));
    expect((await h.view()).status.problem?.fix).toBe("Add the client secret.");
  });

  it("does not call a connection missing before there was one", async () => {
    const h = await googleHarness(google, endpoints);
    expect((await h.view()).status).toEqual({ tone: "off", main: "Not set up" });
    await h.run("save-client", { client_id: google.clientId });
    await h.settings.update("google", { secrets: { client_secret: google.clientSecret } });
    expect((await h.view()).status).toEqual({ tone: "off", main: "Ready to connect" });
  });

  it("keeps a readable key when only the connection is unreadable", async () => {
    const first = await googleHarness(google, endpoints);
    await first.connect();
    const key = await first.section.readSecret("signing_key");
    const other = await googleHarness(google, endpoints, { secrets: box(OTHER_MASTER) });
    await other.connect();
    first.store.current!.state.sections["google"]!.secrets!["refresh_token"] =
      other.store.current!.state.sections["google"]!.secrets!["refresh_token"]!;
    first.store.current!.revision += 1;
    await first.run("disconnect", { start_again: true });
    expect(await first.section.readSecret("signing_key")).toEqual(key);
  });
});

describe("the switch for a stand-in Google", () => {
  afterEach(() => vi.unstubAllEnvs());
  const ACK = "LIP_GOOGLE_TEST_ACKNOWLEDGEMENT";
  const BASE = "LIP_GOOGLE_TEST_BASE_URL";

  it("is off unless both settings are exactly right and the server has no public address", async () => {
    const mode = async () => {
      const { SettingsService } = await import("@loyalty-interchange/server");
      const { MemoryStore } = await import("./settings-fixtures.js");
      const settings = await SettingsService.create({ store: new MemoryStore(), secrets: box(), sections: [googleSettingsSection(context())!] });
      return (await settings.view()).sections["google"]!.info!["test_mode"];
    };
    expect(await mode()).toBe(false);
    vi.stubEnv(ACK, GOOGLE_TEST_ACKNOWLEDGEMENT);
    expect(await mode()).toBe(false);
    vi.stubEnv(BASE, "http://127.0.0.1:9");
    expect(await mode()).toBe(true);
    expect(() => googleSettingsSection(context("https://rewards.example.com"))).toThrow(/LIP_GOOGLE_TEST_BASE_URL/);
    vi.stubEnv(BASE, "https://evil.example.com:444");
    expect(() => googleSettingsSection(context())).toThrow(/cannot be used/);
    vi.stubEnv(BASE, "http://127.0.0.1:9");
    vi.stubEnv(ACK, "yes");
    expect(() => googleSettingsSection(context())).toThrow(/cannot be used/);
  });
});

describe("emailing guests", () => {
  it("is still impossible: the real server refuses a gmail connector", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-google-section-"));
    const platform = await createDemoPlatform({ databasePath: join(directory, "reference.db"), seed: false, program: makeProgram() });
    try {
      expect(platform.settings.sectionIds()).toContain("google");
      await expect(platform.engagement.upsertConnector({ name: "Gmail", type: "gmail", configuration: {}, secret: "a-long-enough-example" }))
        .rejects.toThrow("Connector type gmail is not registered");
    } finally {
      await platform.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
