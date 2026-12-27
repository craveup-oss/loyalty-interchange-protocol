import { describe, expect, it } from "vitest";
import {
  GMAIL_DAILY_LIMIT_DEFAULT,
  GMAIL_DAILY_LIMIT_MAX,
  GMAIL_SPACING_SECONDS_DEFAULT,
  checkGmailQueue,
  gmailLimits,
  type GmailSettings,
  type GoogleConnectionStatus
} from "@loyalty-interchange/server";

const connected: GoogleConnectionStatus = {
  state: "connected", client_secret: { configured: true }, email: "owner@example.test", permissions: { send_mail: true, read_mail: false }, test_mode: false
};
const complete: GmailSettings = {
  sender_name: "Corner Bistro", postal_address: "1 Example Street", public_url: "https://rewards.example.com"
};
const check = (overrides: Partial<Parameters<typeof checkGmailQueue>[0]> = {}) => checkGmailQueue({
  settings: complete, connection: connected, purpose: "marketing", recipients: 12, sentInLastDay: 0, ...overrides
});

describe("limits", () => {
  it("starts conservative and never trusts a stored value that makes no sense", () => {
    expect(gmailLimits({})).toEqual({ dailyLimit: GMAIL_DAILY_LIMIT_DEFAULT, spacingMs: GMAIL_SPACING_SECONDS_DEFAULT * 1000 });
    expect(GMAIL_DAILY_LIMIT_DEFAULT).toBeLessThanOrEqual(100);
    expect(gmailLimits({ daily_limit: 250, spacing_seconds: 10 })).toEqual({ dailyLimit: 250, spacingMs: 10_000 });
    expect(gmailLimits({ daily_limit: 99_999, spacing_seconds: 0 })).toEqual({ dailyLimit: GMAIL_DAILY_LIMIT_MAX, spacingMs: 1000 });
    for (const bad of [0, -5, 1.5, Number.NaN, "40" as unknown as number]) {
      expect(gmailLimits({ daily_limit: bad, spacing_seconds: bad }).dailyLimit).toBe(GMAIL_DAILY_LIMIT_DEFAULT);
    }
    expect(gmailLimits({ spacing_seconds: 100_000 }).spacingMs).toBe(600_000);
  });
});

describe("the check before a message is queued", () => {
  it("allows a marketing message when everything is in place", () => {
    expect(check()).toEqual({ ok: true, remaining_today: GMAIL_DAILY_LIMIT_DEFAULT, unsubscribe: "link" });
    expect(check({ purpose: "transactional", settings: {} })).toEqual({ ok: true, remaining_today: GMAIL_DAILY_LIMIT_DEFAULT, unsubscribe: "none" });
  });

  it("refuses with a plain explanation when Gmail is not ready", () => {
    const states: Array<[GoogleConnectionStatus["state"], RegExp]> = [
      ["not_set_up", /Settings/], ["ready_to_connect", /Connect/], ["reconnect_needed", /Connect again/]
    ];
    for (const [state, expected] of states) {
      const result = check({ connection: { ...connected, state, permissions: { send_mail: false, read_mail: false } } });
      expect(result).toMatchObject({ ok: false });
      if (!result.ok) expect(result.problem).toMatch(expected);
    }
    expect(check({ connection: { ...connected, permissions: { send_mail: false, read_mail: true } } })).toMatchObject({
      ok: false, problem: expect.stringMatching(/not allowed to send.*Allow/)
    });
    expect(check({ recipients: 0 })).toMatchObject({ ok: false, problem: expect.stringMatching(/nobody/i) });
  });

  it("refuses marketing without a postal address", () => {
    expect(check({ settings: { ...complete, postal_address: " " } })).toMatchObject({ ok: false, problem: expect.stringMatching(/postal address/) });
  });

  it("refuses more than one guest at a time without a public address, and allows one", () => {
    const settings = { ...complete, public_url: "http://192.168.1.20:3210" };
    const many = check({ settings, recipients: 2 });
    expect(many).toMatchObject({ ok: false });
    if (!many.ok) {
      expect(many.problem).toMatch(/2 guests/);
      expect(many.problem).toMatch(/public address/);
      expect(many.problem).toMatch(/one guest at a time/);
    }
    expect(check({ settings, recipients: 1 })).toEqual({ ok: true, remaining_today: GMAIL_DAILY_LIMIT_DEFAULT, unsubscribe: "reply" });
    // A message the guest asked for needs no unsubscribe link.
    expect(check({ settings, recipients: 40, purpose: "transactional" })).toMatchObject({ ok: true, unsubscribe: "none" });
  });

  it("refuses a message that would pass the daily limit, with the numbers", () => {
    const result = check({ settings: { ...complete, daily_limit: 50 }, recipients: 30, sentInLastDay: 25 });
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) {
      expect(result.problem).toMatch(/25 more/);
      expect(result.problem).toMatch(/30 guests/);
      expect(result.problem).toMatch(/50/);
    }
    expect(check({ settings: { ...complete, daily_limit: 50 }, recipients: 25, sentInLastDay: 25 })).toMatchObject({ ok: true, remaining_today: 25 });
    expect(check({ settings: { ...complete, daily_limit: 50 }, recipients: 1, sentInLastDay: 80 })).toMatchObject({
      ok: false, problem: expect.stringMatching(/0 more/)
    });
  });
});
