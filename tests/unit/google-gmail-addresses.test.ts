import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gmailHarness, headersOf, type GmailHarness } from "./google-gmail-harness.js";

describe("guests who share one email address", () => {
  let harness: GmailHarness;

  const add = async (id: string, email: string, marketing?: boolean): Promise<void> => {
    await harness.customers.upsertProfile({
      member_id: id, email, ...(marketing === undefined ? {} : { consent: { marketing, source: "checkout" } })
    });
  };
  const recipients = (): string[] => harness.google.sent.map(({ raw }) => headersOf(raw).get("to")!);

  beforeEach(async () => {
    harness = await gmailHarness();
    await add("dan", "ADA@Example.test", true);
    await harness.campaigns.upsertSegment({ segment_id: "couple", name: "Couple", member_ids: ["ada", "dan"] });
  });

  afterEach(async () => {
    await harness.close();
  });

  it("get one copy of a marketing message, whatever the letter case", async () => {
    const job = await harness.send({ segment: "couple" });
    expect(job.status).toBe("completed");
    expect(job.deliveries).toEqual([
      expect.objectContaining({ member_id: "ada", status: "delivered" }),
      expect.objectContaining({ member_id: "dan", status: "skipped", attempts: 0, error: "address_already_in_job" })
    ]);
    expect(recipients()).toHaveLength(1);
    // A second marketing message is a new job, and again goes out once.
    await harness.send({ segment: "couple" });
    expect(recipients()).toHaveLength(2);
  });

  it("do not get a second copy when nobody knows whether the first went out", async () => {
    harness.google.sendBehaviours = ["accept_then_drop"];
    const job = await harness.send({ segment: "couple" });
    expect(job.deliveries).toEqual([
      expect.objectContaining({ status: "failed" }), expect.objectContaining({ status: "skipped", error: "address_already_in_job" })
    ]);
    expect(harness.google.requests.send).toBe(1);
  });

  it("each get a message they asked for", async () => {
    const job = await harness.send({ segment: "couple", purpose: "transactional" });
    expect(job.deliveries.map(({ status }) => status)).toEqual(["delivered", "delivered"]);
  });

  it("get no marketing once one of them said no, even in a message to the other alone", async () => {
    await harness.customers.setMarketingConsent("dan", false, "unsubscribe_link");
    const both = await harness.send({ segment: "couple" });
    expect(both.deliveries).toEqual([
      expect.objectContaining({ member_id: "ada", status: "skipped", error: "address_opted_out" }),
      expect.objectContaining({ member_id: "dan", status: "skipped", error: "marketing_consent_required" })
    ]);
    const alone = await harness.send({ segment: "ada-only" });
    expect(alone.deliveries[0]).toMatchObject({ status: "skipped", attempts: 0, error: "address_opted_out" });
    expect(recipients()).toEqual([]);
    expect((await harness.send({ segment: "ada-only", purpose: "transactional" })).status).toBe("completed");
  });

  it("stop the message when the other one says no during the wait", async () => {
    await harness.send({ segment: "cy-only", purpose: "transactional" });
    const sleeping = harness.holdNextSleep();
    const running = harness.send({ segment: "ada-only" });
    await sleeping.started;
    await harness.customers.setMarketingConsent("dan", false, "unsubscribe_link");
    sleeping.release();
    expect((await running).deliveries[0]).toMatchObject({ status: "skipped", error: "address_opted_out" });
    expect(recipients()).toHaveLength(1);
  });

  it("are not held back by someone at the address who was never asked", async () => {
    await add("eve", "cy@example.test");
    expect(harness.customers.profile("eve")?.consent).toMatchObject({ marketing: false, source: "not_asked" });
    expect((await harness.send({ segment: "cy-only" })).status).toBe("completed");
  });

  it("still reach the other guest when the first one was erased before the message went out", async () => {
    const queued = await harness.queue({ segment: "couple" });
    harness.engine.eraseMember("ada");
    // The erase is not finished: the profile, and so the address, is still stored.
    const job = await harness.engagement.runJob(queued.job_id);
    expect(job.deliveries).toEqual([
      expect.objectContaining({ member_id: "ada", status: "pending" }), expect.objectContaining({ member_id: "dan", status: "delivered" })
    ]);
  });
});
