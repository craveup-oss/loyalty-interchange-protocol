import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gmailStatusFacts } from "@loyalty-interchange/server";
import { gmailHarness, type GmailHarness } from "./google-gmail-harness.js";

describe("the facts Settings shows about Gmail", () => {
  let harness: GmailHarness;
  const facts = () => gmailStatusFacts({
    connection: harness.connection, settings: harness.settings, log: harness.log, now: () => harness.clock.now
  });

  beforeEach(async () => {
    harness = await gmailHarness({ daily_limit: 40 });
  });

  afterEach(async () => {
    await harness.close();
  });

  it("says who is connected, each permission on its own line, and how much room is left today", async () => {
    await harness.send();
    expect(await facts()).toEqual({
      state: "connected",
      connected_as: "owner@example.test",
      permissions: [
        { permission: "send_mail", label: "Send mail from this address", allowed: true },
        { permission: "read_mail", label: "Read mail, to find guests' replies", allowed: false }
      ],
      can_send: true,
      daily_limit: 40,
      sent_last_day: 2,
      remaining_today: 38,
      spacing_seconds: 3,
      needs_a_look: 0,
      marketing: { ready: true, unsubscribe: "link" },
      test_mode: true
    });
  });

  it("says what is missing before marketing can be sent, and counts what needs a look", async () => {
    harness.google.sendBehaviours = [{ status: 500 }];
    await harness.send({ segment: "ada-only" });
    await harness.settings.update((current) => ({ ...current, postal_address: "", public_url: "" }));
    expect(await facts()).toMatchObject({
      can_send: true, needs_a_look: 1, sent_last_day: 1,
      marketing: { ready: false, problem: expect.stringMatching(/postal address/), unsubscribe: "reply" }
    });
  });

  it("says sending is off after a disconnect, without an address", async () => {
    await harness.connection.disconnect();
    const after = await facts();
    expect(after).toMatchObject({ state: "ready_to_connect", can_send: false });
    expect(after).not.toHaveProperty("connected_as");
    expect(after.permissions.map(({ allowed }) => allowed)).toEqual([false, false]);
  });
});
