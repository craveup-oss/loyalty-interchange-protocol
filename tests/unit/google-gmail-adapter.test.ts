import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GMAIL_READ_SCOPE, createUnsubscribeToken, googleSigningKey, handleUnsubscribeRequest } from "@loyalty-interchange/server";
import { REDIRECT, bodyOf, gmailHarness, headersOf, type GmailHarness } from "./google-gmail-harness.js";

describe("sending through Gmail", () => {
  let harness: GmailHarness;

  beforeEach(async () => {
    harness = await gmailHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  it("sends one email to each guest who agreed, from the connected address, and never to anyone else", async () => {
    const job = await harness.send();
    expect(job.status).toBe("completed");
    expect(job.deliveries).toEqual([
      expect.objectContaining({ member_id: "ada", status: "delivered" }),
      expect.objectContaining({ member_id: "ben", status: "skipped", error: "marketing_consent_required" }),
      expect.objectContaining({ member_id: "cy", status: "delivered" })
    ]);
    expect(harness.google.requests.send).toBe(2);
    const [first, second] = harness.google.sent.map(({ raw }) => headersOf(raw));
    expect(first!.get("to")).toBe("\"Ada Lovelace\" <ada@example.test>");
    expect(second!.get("to")).toBe("\"Cy Young\" <cy@example.test>");
    for (const { raw } of harness.google.sent) {
      const headers = headersOf(raw);
      expect(headers.get("from")).toBe("\"Corner Bistro\" <owner@example.test>");
      expect(headers.get("subject")).toBe("Soup of the day");
      expect(headers.has("bcc")).toBe(false);
      expect(headers.has("cc")).toBe(false);
      // One guest per message: no other guest's address appears anywhere in it.
      expect(raw.match(/[a-z]+@example\.test/g)).toHaveLength(2);
      expect(raw).not.toContain("ben@example.test");
    }
  });

  it("puts a working unsubscribe link, the one-click header and the postal address on marketing email", async () => {
    await harness.send({ segment: "ada-only" });
    const raw = harness.google.sent[0]!.raw;
    const link = `https://rewards.example.com/unsubscribe/${createUnsubscribeToken(await googleSigningKey(harness.secrets), "ada")}`;
    expect(headersOf(raw).get("list-unsubscribe")).toBe(`<${link}>`);
    expect(headersOf(raw).get("list-unsubscribe-post")).toBe("List-Unsubscribe=One-Click");
    const body = bodyOf(raw).replace(/=\r\n/g, "").replace(/=3D/g, "=");
    expect(body).toContain("Tomato and basil, all week.");
    expect(body).toContain("Corner Bistro");
    expect(body).toContain("1 Example Street, Springfield, 00000");
    expect(body).toContain(link);

    // The guest uses the link, and the next marketing message is not sent to them.
    const token = link.slice(link.lastIndexOf("/") + 1);
    const answer = await handleUnsubscribeRequest({ method: "POST", token, secrets: harness.secrets, consent: harness.customers });
    expect(answer.status).toBe(200);
    const next = await harness.send();
    expect(next.deliveries).toEqual([
      expect.objectContaining({ member_id: "ada", status: "skipped", error: "marketing_consent_required" }),
      expect.objectContaining({ member_id: "ben", status: "skipped" }),
      expect.objectContaining({ member_id: "cy", status: "delivered" })
    ]);
    expect(harness.google.sent.map(({ raw: message }) => headersOf(message).get("to"))).toEqual([
      "\"Ada Lovelace\" <ada@example.test>", "\"Cy Young\" <cy@example.test>"
    ]);
  });

  it("shows exactly what would be sent and to whom, without sending or recording anything", async () => {
    const delivery = {
      message_id: "preview", member: harness.engine.member("ada")!, template_id: "note",
      content: { subject: "Soup of the day", text: "Tomato and basil, all week." },
      purpose: "marketing" as const, occurred_at: new Date().toISOString()
    };
    const preview = await harness.adapter.preview(delivery, 1);
    expect(preview).toMatchObject({
      from: { email: "owner@example.test", name: "Corner Bistro" },
      to: { email: "ada@example.test", name: "Ada Lovelace" },
      subject: "Soup of the day"
    });
    expect(preview.text).toMatch(/^Tomato and basil, all week\.\n\n-- \nCorner Bistro\n1 Example Street/);
    expect(preview.text).toContain("https://rewards.example.com/unsubscribe/");
    expect(harness.google.requests.send).toBe(0);
    expect(harness.log.sentSince(new Date(0))).toBe(0);

    // What is shown is what goes out.
    await harness.send({ segment: "ada-only" });
    const sent = bodyOf(harness.google.sent[0]!.raw).replace(/=\r\n/g, "").replace(/=3D/g, "=").replace(/=20\r\n/g, " \r\n");
    expect(sent).toBe(`${preview.text.replace(/\n/g, "\r\n")}\r\n`);

    await harness.settings.update((current) => ({ ...current, postal_address: "" }));
    await expect(harness.adapter.preview(delivery, 1)).rejects.toThrowError(/postal address/);
    expect((await harness.adapter.preview({ ...delivery, purpose: "transactional" }, 1)).text).toBe("Tomato and basil, all week.");
  });

  it("leaves the marketing footer and headers off a message the guest asked for", async () => {
    await harness.settings.write({ ...harness.settings.current, postal_address: "", public_url: "" });
    const job = await harness.send({ purpose: "transactional", content: { subject: "Your reward is ready", text: "Show this at the counter." } });
    expect(job.deliveries.map(({ status }) => status)).toEqual(["delivered", "delivered", "delivered"]);
    for (const { raw } of harness.google.sent) {
      expect(headersOf(raw).has("list-unsubscribe")).toBe(false);
      expect(bodyOf(raw)).toBe("Show this at the counter.\r\n");
    }
  });

  it("refuses marketing email until the postal address is filled in", async () => {
    await harness.settings.write({ ...harness.settings.current, postal_address: "  " });
    const job = await harness.send({ segment: "ada-only" });
    expect(job.deliveries[0]).toMatchObject({ status: "failed" });
    expect(job.deliveries[0]!.error).toMatch(/postal address/);
    expect(harness.google.requests.send).toBe(0);
  });

  it("tells a single guest to reply to stop when the server has no public address", async () => {
    await harness.settings.write({ ...harness.settings.current, public_url: "" });
    await harness.send({ segment: "ada-only" });
    const raw = harness.google.sent[0]!.raw;
    expect(headersOf(raw).has("list-unsubscribe")).toBe(false);
    expect(bodyOf(raw)).toMatch(/reply to this email/);
    expect(bodyOf(raw)).not.toContain("/unsubscribe/");
    expect(bodyOf(raw)).toContain("1 Example Street");
  });

  it("refuses a message without a subject, text, or an address to send it to", async () => {
    const empty = await harness.send({ segment: "ada-only", content: { subject: "Hi" } });
    expect(empty.deliveries[0]!.error).toMatch(/subject and text/);
    const header = await harness.send({ segment: "ada-only", content: { subject: "Hi\r\nBcc: cy@example.test", text: "x" } });
    expect(header.deliveries[0]!.error).toMatch(/single line/);
    await harness.customers.upsertProfile({ member_id: "nomail", consent: { marketing: true, source: "checkout" } });
    await harness.campaigns.upsertSegment({ segment_id: "nomail", name: "No address", member_ids: ["nomail"] });
    const unreachable = await harness.send({ segment: "nomail", content: { subject: "Hi", text: "x" } });
    expect(unreachable.deliveries[0]!.error).toMatch(/no email address/);
    expect(harness.google.requests.send).toBe(0);
  });

  it("keeps guests' details out of every stored error", async () => {
    harness.google.sendBehaviours = [{ status: 400, reason: "invalidArgument" }, { status: 500 }];
    const job = await harness.send();
    const errors = job.deliveries.map(({ error }) => error ?? "").join(" ");
    expect(errors).toMatch(/Google did not accept/);
    expect(errors).toMatch(/Sent folder/);
    expect(errors).not.toMatch(/example\.test|Ada|Cy|Lovelace|Scripted/);
  });

  it("spaces messages out, and keeps the spacing across jobs", async () => {
    await harness.send();
    expect(harness.waits).toEqual([3000]);
    await harness.send({ segment: "ada-only", purpose: "transactional" });
    expect(harness.waits).toEqual([3000, 3000]);
    harness.clock.now += 60_000;
    await harness.send({ segment: "ada-only", purpose: "transactional", content: { subject: "Again", text: "x" } });
    expect(harness.waits).toEqual([3000, 3000]);
  });

  it("stops at the daily limit and says the message will not go out by itself", async () => {
    await harness.settings.write({ ...harness.settings.current, daily_limit: 1 });
    const job = await harness.send();
    expect(job.deliveries.map(({ status }) => status)).toEqual(["delivered", "skipped", "failed"]);
    expect(job.deliveries[2]!.error).toMatch(/limit.*not sent/i);
    expect(harness.google.requests.send).toBe(1);
    // A day later there is room again.
    harness.clock.now += 24 * 60 * 60_000 + 1;
    const next = await harness.send({ segment: "ada-only", purpose: "transactional" });
    expect(next.status).toBe("completed");
  });

  it("uses a fresh access token once when Google says the old one ran out", async () => {
    harness.google.expireAccessTokens();
    const job = await harness.send({ segment: "ada-only" });
    expect(job.status).toBe("completed");
    expect(harness.google.requests).toMatchObject({ send: 2, refresh: 1 });
    expect(harness.google.sent).toHaveLength(1);
  });

  it("does not try to send when the owner allowed reading mail but not sending", async () => {
    harness.google.grantedScopes = ["openid", "email", GMAIL_READ_SCOPE];
    const { url } = await harness.connection.begin({ redirect_uri: REDIRECT, binding: "session", permissions: ["send_mail", "read_mail"] });
    await harness.connection.complete({ ...(await harness.google.consent(url)), binding: "session" });
    const job = await harness.send({ segment: "ada-only" });
    expect(job.deliveries[0]).toMatchObject({ status: "failed" });
    expect(job.deliveries[0]!.error).toMatch(/not allowed to send.*Allow/);
    expect(harness.google.requests.send).toBe(0);
  });

  it("stops sending and asks the owner to connect again when Google refuses the refresh", async () => {
    harness.google.expireAccessTokens();
    harness.google.refuseRefresh = true;
    const job = await harness.send();
    expect(job.deliveries[0]).toMatchObject({ status: "failed" });
    expect(job.deliveries[0]!.error).toMatch(/Connect again/);
    expect(job.deliveries[2]!.error).toMatch(/Connect again/);
    expect(harness.google.sent).toHaveLength(0);
    expect((await harness.connection.status()).state).toBe("reconnect_needed");
    expect(await harness.secrets.read("google.refresh_token")).toBeUndefined();
    expect(harness.log.needingReview()).toEqual([]);
  });
});
