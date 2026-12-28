import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GoogleEndpoints } from "@loyalty-interchange/server";
import { FakeGoogle } from "./google-fakes.js";
import { googleHarness, type GoogleHarness, type Told } from "./google-settings-harness.js";

interface Preview extends Told {
  email: { id: string; from: string; to: string; subject: string; text: string; fingerprint: string };
}

describe("Send a test email to yourself", () => {
  let google: FakeGoogle;
  let endpoints: GoogleEndpoints;
  let h: GoogleHarness;
  beforeEach(async () => {
    google = new FakeGoogle();
    endpoints = await google.start();
    h = await googleHarness(google, endpoints);
    await h.connect();
    await h.settings.update("google", { values: { sender_name: "Example Bistro", postal_address: "1 Example Street, Exampletown" } });
  });
  afterEach(() => google.stop());

  const preview = async (): Promise<Preview["email"]> => (await h.run<Preview>("preview-test")).email;
  const send = ({ id, fingerprint }: Preview["email"], more: Record<string, unknown> = {}) => h.run("send-test", { id, fingerprint, ...more });
  const info = async () => (await h.view()).info;

  it("shows exactly what goes out, then sends that to the connected address alone", async () => {
    const shown = await preview();
    expect(shown).toMatchObject({
      from: "Example Bistro <owner@example.test>", to: "owner@example.test", subject: "Test email from OpenRegulars"
    });
    expect(shown.text).toContain("1 Example Street, Exampletown");
    expect(google.sent).toHaveLength(0);

    expect(await send(shown, { to: "guest@example.test", email: { to: "guest@example.test" } }))
      .toEqual({ ok: true, message: "Sent to owner@example.test. Look in that inbox." });

    expect(google.sent).toHaveLength(1);
    const raw = google.sent[0]!.raw;
    expect(raw).toContain("To: owner@example.test\r\n");
    expect(raw).toContain("From: \"Example Bistro\" <owner@example.test>\r\n");
    expect(raw).toContain(`Subject: ${shown.subject}\r\n`);
    expect(raw).not.toContain("guest@example.test");
    const body = raw.slice(raw.indexOf("\r\n\r\n")).replaceAll("=\r\n", "").replaceAll("=20", " ").replaceAll("\r\n", "\n");
    expect(body.trim()).toBe(shown.text);
    expect(await info()).toMatchObject({ sent_last_day: 1, last_test: { state: "sent" } });
  });

  it("sends nothing when what was shown is no longer what would go out", async () => {
    const shown = await preview();
    await h.settings.update("google", { values: { sender_name: "Another Name" } });
    expect(await send(shown)).toMatchObject({ ok: false, message: expect.stringMatching(/changed/) });
    await expect(h.run("send-test", {})).rejects.toMatchObject({ status: 422 });
    expect(google.sent).toHaveLength(0);
  });

  it("sends once for one confirmation, however often it is pressed", async () => {
    const shown = await preview();
    const answers = await Promise.all([send(shown), send(shown)]);
    expect(answers.filter(({ ok }) => ok)).toHaveLength(1);
    expect(google.requests.send).toBe(1);
  });

  it("never tries again when nobody knows whether it went out, and counts it", async () => {
    google.sendBehaviours = ["accept_then_drop"];
    const shown = await preview();
    expect(await send(shown)).toMatchObject({ ok: false, message: expect.stringMatching(/may or may not/) });
    expect(await send(shown)).toMatchObject({ ok: false });
    expect(google.requests.send).toBe(1);
    expect(await info()).toMatchObject({ sent_last_day: 1, last_test: { state: "unknown" } });
  });

  it("counts against the daily limit across servers, and frees it after a day", async () => {
    let now = Date.now();
    h = await googleHarness(google, endpoints, { store: h.store, now: () => now });
    await h.settings.update("google", { values: { daily_limit: 1 } });
    const other = await googleHarness(google, endpoints, { store: h.store, now: () => now });
    const mine = await preview();
    const theirs = (await other.run<Preview>("preview-test")).email;
    const results = await Promise.all([send(mine), other.run("send-test", { id: theirs.id, fingerprint: theirs.fingerprint })]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(google.sent).toHaveLength(1);
    expect(await h.run("preview-test")).toMatchObject({ ok: false, message: expect.stringMatching(/daily limit of 1/) });
    now += 24 * 60 * 60_000 + 1;
    expect(await h.run("preview-test")).toMatchObject({ ok: true });
  });

  it("does not count what Google refused, and says why in the owner's words", async () => {
    for (const [behaviour, words] of [
      [{ status: 403, reason: "accessNotConfigured" }, /Gmail API/], [{ status: 429 }, /slow down/], [{ status: 400 }, /did not accept/]
    ] as const) {
      google.sendBehaviours = [behaviour];
      const told = await send(await preview());
      expect(told).toMatchObject({ ok: false, message: expect.stringMatching(words) });
      expect(told.message).not.toMatch(/Scripted|guest|tried again/);
    }
    expect((await info())["sent_last_day"]).toBe(0);
  });

  it("renews an access Google no longer takes and sends once", async () => {
    const shown = await preview();
    google.expireAccessTokens();
    expect(await send(shown)).toMatchObject({ ok: true });
    expect(google.sent).toHaveLength(1);
  });

  it("stops when the access ended between showing and sending", async () => {
    const shown = await preview();
    google.expireAccessTokens();
    google.endRefreshTokens();
    expect(await send(shown)).toMatchObject({ ok: false, message: expect.stringMatching(/Connect again/) });
    expect(await info()).toMatchObject({ state: "reconnect_needed", sent_last_day: 0 });
  });

  it("sends nothing after another server disconnected the account", async () => {
    const shown = await preview();
    const other = await googleHarness(google, endpoints, { store: h.store });
    await other.run("disconnect");
    expect(await send(shown)).toMatchObject({ ok: false });
    expect(google.requests.send).toBe(0);
  });

  it("sends from the new account at once after another server switched accounts", async () => {
    const before = await preview();
    const other = await googleHarness(google, endpoints, { store: h.store });
    google.accountEmail = "second@example.test";
    await other.connect();
    expect(await send(before)).toMatchObject({ ok: false, message: expect.stringMatching(/changed/) });
    expect(await send(await preview())).toEqual({ ok: true, message: "Sent to second@example.test. Look in that inbox." });
    expect(google.sent.map(({ raw }) => /^To: (.*)\r$/m.exec(raw)?.[1])).toEqual(["second@example.test"]);
  });

  it("says already when showing the email that a connected address cannot be sent from", async () => {
    google.accountEmail = "\u00f6wner@example.test";
    await h.connect();
    expect(await h.run("preview-test")).toEqual({ ok: false, message: expect.stringMatching(/letters or signs.*nothing was sent/i) });
    expect(google.requests.send).toBe(0);
    expect((await info())["sent_last_day"]).toBe(0);
  });

  it("does not send when the attempt cannot be written down first", async () => {
    const shown = await preview();
    h.store.failNextSave = true;
    await expect(send(shown)).rejects.toThrow();
    expect(google.requests.send).toBe(0);
  });

  it("reads an attempt that was cut off as one that may have gone out", async () => {
    await h.section.change(({ values }) => ({ values: { ...values, tests: [{ id: "a", at: new Date().toISOString(), state: "sending" }] } }));
    expect((await info())["last_test"]).toMatchObject({ state: "unknown" });
  });
});
