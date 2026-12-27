import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageJob } from "@loyalty-interchange/server";
import { gmailHarness, type GmailHarness } from "./google-gmail-harness.js";

/** Runs the scheduler until nothing is due, moving the clock past each retry delay. */
async function exhaust(harness: GmailHarness, jobId: string): Promise<MessageJob> {
  for (let round = 0; round < 8; round += 1) {
    vi.setSystemTime(Date.now() + 61_000);
    await harness.engagement.runDueJobs();
  }
  return harness.engagement.snapshot().jobs.find(({ job_id }) => job_id === jobId)!;
}

describe("never sending the same message twice", () => {
  let harness: GmailHarness;

  beforeEach(async () => {
    // Only the date is faked: the scheduler's retry delays use it, and real timers keep the network working.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-01T10:00:00.000Z") });
    harness = await gmailHarness({}, 150);
  });

  afterEach(async () => {
    await harness.close();
    vi.useRealTimers();
  });

  const unknownOutcomes = [
    ["the connection drops after Google took the message", "accept_then_drop"],
    ["Google answers with a server error", { status: 500 }],
    ["Google answers 503", { status: 503 }],
    ["the answer cannot be read", "accept_unreadable"],
    ["Google does not answer in time", "hang"]
  ] as const;

  for (const [title, behaviour] of unknownOutcomes) {
    it(`asks Google once and marks the delivery as needing a look when ${title}`, async () => {
      harness.google.sendBehaviours = [behaviour];
      const first = await harness.send({ segment: "ada-only" });
      expect(first.deliveries[0]).toMatchObject({ status: "failed", attempts: 1 });
      expect(first.deliveries[0]!.error).toMatch(/Sent folder/);
      expect(harness.google.requests.send).toBe(1);

      const settled = await exhaust(harness, first.job_id);
      // The scheduler retried, and every retry was stopped before it reached Google.
      expect(settled.deliveries[0]).toMatchObject({ status: "failed", attempts: 5 });
      expect(settled.deliveries[0]!.error).toMatch(/Sent folder/);
      expect(settled.status).toBe("failed");
      expect(harness.google.requests.send).toBe(1);
      expect(harness.log.needingReview()).toEqual([
        expect.objectContaining({ message_id: first.deliveries[0]!.delivery_id, member_id: "ada", state: "needs_review" })
      ]);
      // Running the job by hand does not get around it either.
      await harness.engagement.runJob(first.job_id);
      expect(harness.google.requests.send).toBe(1);
    });
  }

  const clearRefusals = [
    ["Google asks to slow down", { status: 429, reason: "rateLimitExceeded" }, /slow down/],
    ["Google reports a rate limit as 403", { status: 403, reason: "userRateLimitExceeded" }, /slow down/],
    ["Google refuses the request", { status: 403, reason: "domainPolicy" }, /refused/],
    ["Google rejects the message", { status: 400, reason: "invalidArgument" }, /did not accept/]
  ] as const;

  for (const [title, behaviour, message] of clearRefusals) {
    it(`tries again later when ${title}, because the message clearly did not go`, async () => {
      harness.google.sendBehaviours = [behaviour];
      const first = await harness.send({ segment: "ada-only" });
      expect(first.deliveries[0]).toMatchObject({ status: "failed", attempts: 1 });
      expect(first.deliveries[0]!.error).toMatch(message);
      expect(harness.google.sent).toHaveLength(0);
      expect(harness.log.needingReview()).toEqual([]);

      const settled = await exhaust(harness, first.job_id);
      expect(settled.deliveries[0]).toMatchObject({ status: "delivered", attempts: 2 });
      expect(settled.status).toBe("completed");
      expect(harness.google.sent).toHaveLength(1);
      expect(harness.google.requests.send).toBe(2);
    });
  }

  it("tries again later when no connection to Google could be opened at all", async () => {
    // A port where nothing listens: the request cannot have left this machine.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const dead = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    harness.reroute(dead);
    const first = await harness.send({ segment: "ada-only" });
    expect(first.deliveries[0]).toMatchObject({ status: "failed", attempts: 1 });
    expect(first.deliveries[0]!.error).toMatch(/could not be reached/);
    expect(harness.log.needingReview()).toEqual([]);
    harness.reroute(undefined);
    const settled = await exhaust(harness, first.job_id);
    expect(settled.deliveries[0]).toMatchObject({ status: "delivered", attempts: 2 });
    expect(harness.google.sent).toHaveLength(1);
  });

  it("does not send again when a delivery was made but could not be recorded as delivered", async () => {
    const queued = await harness.queue({ segment: "ada-only" });
    const delivery = queued.deliveries[0]!;
    const member = harness.engine.member("ada")!;
    const input = {
      connector: { connector_id: "gmail", name: "Gmail", type: "gmail", active: true, created_at: "", updated_at: "" },
      configuration: {},
      recipients: 1,
      queued_at: queued.created_at,
      recheck: () => member,
      delivery: {
        message_id: delivery.delivery_id, member, template_id: "note",
        content: { subject: "Soup of the day", text: "Tomato and basil, all week." },
        purpose: "marketing" as const, occurred_at: new Date().toISOString()
      }
    };
    await harness.adapter.deliver(input);
    // The job still says "pending", as after a crash between sending and saving.
    const job = await harness.engagement.runJob(queued.job_id);
    expect(job.deliveries[0]).toMatchObject({ status: "delivered" });
    expect(harness.google.sent).toHaveLength(1);
    expect(harness.google.requests.send).toBe(1);
  });

  it("marks the delivery delivered when the owner settles it as sent before the job has given up", async () => {
    harness.google.sendBehaviours = [{ status: 500 }];
    const first = await harness.send({ segment: "ada-only" });
    const id = first.deliveries[0]!.delivery_id;
    expect(await harness.log.settle(id, "sent", new Date())).toBe(true);
    vi.setSystemTime(Date.now() + 61_000);
    const job = await harness.engagement.runJob(first.job_id);
    expect(job.deliveries[0]).toMatchObject({ status: "delivered" });
    expect(harness.google.requests.send).toBe(1);
  });

  it("only clears the record once the job has given up: settling then changes nothing in the job and sends nothing", async () => {
    harness.google.sendBehaviours = [{ status: 500 }, { status: 500 }];
    const one = await exhaust(harness, (await harness.send({ segment: "ada-only" })).job_id);
    const two = await exhaust(harness, (await harness.send({ segment: "ada-only", content: { subject: "Second", text: "x" } })).job_id);
    expect(harness.google.requests.send).toBe(2);
    expect(await harness.log.settle(one.deliveries[0]!.delivery_id, "sent", new Date())).toBe(true);
    expect(await harness.log.settle(two.deliveries[0]!.delivery_id, "not_sent", new Date())).toBe(true);
    expect(harness.log.needingReview()).toEqual([]);
    for (const job of [one, two]) {
      vi.setSystemTime(Date.now() + 61_000);
      const after = await harness.engagement.runJob(job.job_id);
      // The message job has used its attempts, so it neither becomes delivered nor sends again.
      expect(after.deliveries[0]).toMatchObject({ status: "failed", attempts: 5 });
    }
    expect(harness.google.requests.send).toBe(2);
  });

  it("does not wait out the spacing for a delivery it is not going to send", async () => {
    harness.google.sendBehaviours = [{ status: 500 }];
    const first = await harness.send({ segment: "ada-only" });
    const waits = harness.waits.length;
    await exhaust(harness, first.job_id);
    expect(harness.waits).toHaveLength(waits);
  });

  it("writes the attempt down only once the wait is over, so a restart during the wait loses nothing", async () => {
    await harness.send({ segment: "ada-only", purpose: "transactional" });
    const sleeping = harness.holdNextSleep();
    const running = harness.send({ segment: "ada-only" });
    await sleeping.started;
    // Still waiting for the spacing: nothing has been handed to Google, and nothing says it was.
    expect(harness.log.sentSince(new Date(0))).toBe(1);
    sleeping.release();
    expect((await running).status).toBe("completed");
    expect(harness.log.sentSince(new Date(0))).toBe(2);
  });
});
