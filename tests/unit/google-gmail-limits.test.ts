import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GmailMessagingAdapter, type ConnectorDeliveryInput } from "@loyalty-interchange/server";
import { gmailHarness, type GmailHarness } from "./google-gmail-harness.js";

const DAY = 24 * 60 * 60_000;
const text = { purpose: "transactional", segment: "ada-only" } as const;

describe("pacing, limits and refusals when sending through Gmail", () => {
  let harness: GmailHarness;

  /** Hands one message straight to an adapter, as the message job would. */
  const direct = (adapter: GmailMessagingAdapter, id: string): Promise<void> => adapter.deliver({
    delivery: {
      message_id: id, member: harness.engine.member("ada")!, template_id: "note", content: { subject: "Hi", text: "x" },
      purpose: "transactional", occurred_at: new Date().toISOString()
    },
    recipients: 1,
    queued_at: new Date(harness.clock.now).toISOString(),
    recheck: () => harness.engine.member("ada")!
  } satisfies Partial<ConnectorDeliveryInput>);

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    harness = await gmailHarness();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await harness.close();
  });

  for (const [title, jump] of [["a day back", -DAY], ["ten years back", -3650 * DAY], ["a day ahead", DAY]] as const) {
    it(`waits exactly the usual spacing when the computer's clock is set ${title}`, async () => {
      await harness.send(text);
      harness.clock.now += jump;
      harness.clock.jump += jump;
      await harness.send(text);
      expect(harness.waits).toEqual([3000]);
    });
  }

  it("waits after a restart too, and no longer than the spacing when the clock was set back", async () => {
    await direct(harness.adapter, "m1");
    await direct(harness.restartAdapter(), "m2");
    harness.clock.now -= DAY;
    await direct(harness.restartAdapter(), "m3");
    expect(harness.waits).toEqual([3000, 3000]);
  });

  it("counts a message that may have gone out when spacing the next one after a restart", async () => {
    harness.google.sendBehaviours = [{ status: 500 }];
    await expect(direct(harness.adapter, "m1")).rejects.toThrow(/Sent folder/);
    await direct(harness.restartAdapter(), "m2");
    expect(harness.waits).toEqual([3000]);
  });

  it("sends one at a time, so two jobs running together cannot pass the daily limit", async () => {
    await harness.settings.update((current) => ({ ...current, daily_limit: 1 }));
    const jobs = await Promise.all([harness.send(text), harness.send({ purpose: "transactional", segment: "cy-only" })]);
    expect(jobs.map(({ deliveries }) => deliveries[0]!.status).sort()).toEqual(["delivered", "failed"]);
    expect(harness.google.requests.send).toBe(1);
  });

  it("refuses marketing to several guests without a public address, because they would have no link to stop it", async () => {
    await harness.settings.update((current) => ({ ...current, public_url: "" }));
    const job = await harness.send();
    expect(job.deliveries.map(({ status }) => status)).toEqual(["failed", "skipped", "failed"]);
    for (const { error } of [job.deliveries[0]!, job.deliveries[2]!]) expect(error).toMatch(/2 guests.*public address/);
    expect(harness.google.requests.send).toBe(0);
    expect((await harness.send({ purpose: "transactional" })).status).toBe("completed");
  });

  it("shows the same refusal in the preview", async () => {
    await harness.settings.update((current) => ({ ...current, public_url: "" }));
    const delivery = {
      message_id: "preview", member: harness.engine.member("ada")!, template_id: "note", content: { subject: "Hi", text: "x" },
      purpose: "marketing" as const, occurred_at: new Date().toISOString()
    };
    await expect(harness.adapter.preview(delivery, 2)).rejects.toThrow(/public address/);
    expect((await harness.adapter.preview(delivery, 1)).text).toMatch(/reply to this email/);
  });

  it("keeps the words of a storage failure out of the delivery record", async () => {
    harness.logStore.failNextSave = true;
    const record = await harness.send(text);
    vi.spyOn(harness.settings, "read").mockRejectedValueOnce(new Error("disk full at /srv/ada@example.test"));
    const settings = await harness.send(text);
    vi.spyOn(harness.secrets, "read").mockRejectedValueOnce(new Error("disk full"));
    const secrets = await harness.send({ segment: "ada-only" });
    for (const job of [record, settings, secrets]) {
      expect(job.deliveries[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/own records.*not sent/) });
      expect(job.deliveries[0]!.error).not.toMatch(/disk|srv|example/);
    }
    expect(harness.google.requests.send).toBe(0);
    expect(harness.log.needingReview()).toEqual([]);
  });

  for (const [syscall, outcome] of [["connect", /could not be reached/], ["read", /Sent folder/]] as const) {
    it(`reads "no route" during ${syscall} as ${syscall === "connect" ? "not sent" : "unknown"}`, async () => {
      for (const code of ["EHOSTUNREACH", "ENETUNREACH"]) {
        const adapter = new GmailMessagingAdapter({
          connection: harness.connection, settings: harness.settings, secrets: harness.secrets, log: harness.log,
          contactFor: () => ({ email: "ada@example.test" }), sleep: async () => undefined,
          fetch: async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code, syscall }) }); }
        });
        await expect(direct(adapter, code)).rejects.toThrow(outcome);
      }
      expect(harness.log.needingReview()).toHaveLength(syscall === "connect" ? 0 : 2);
    });
  }
});

describe("a message older than the record of what was sent", () => {
  let harness: GmailHarness;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-01T10:00:00.000Z") });
    harness = await gmailHarness();
  });

  afterEach(async () => {
    await harness.close();
    vi.useRealTimers();
  });

  const pass = (milliseconds: number): void => {
    vi.setSystemTime(Date.now() + milliseconds);
    harness.clock.now += milliseconds;
  };

  it("is refused, because nothing would show that it already went out", async () => {
    const queued = await harness.queue(text);
    // Sent, but the job was not updated, as after a crash.
    await harness.adapter.deliver({
      delivery: {
        message_id: queued.deliveries[0]!.delivery_id, member: harness.engine.member("ada")!, template_id: "note",
        content: queued.content, purpose: "transactional", occurred_at: new Date().toISOString()
      },
      recipients: 1, queued_at: queued.created_at, recheck: () => harness.engine.member("ada")!
    });
    pass(7 * DAY);
    // The next message drops records that are a week old.
    await harness.send({ purpose: "transactional", segment: "cy-only" });
    expect(harness.log.decided(queued.deliveries[0]!.delivery_id)).toBeUndefined();
    const job = await harness.engagement.runJob(queued.job_id);
    expect(job.deliveries[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/more than 7 days ago/) });
    expect(harness.google.requests.send).toBe(2);
  });

  it("is still sent just before that", async () => {
    const queued = await harness.queue(text);
    pass(7 * DAY - 60_000);
    expect((await harness.engagement.runJob(queued.job_id)).status).toBe("completed");
  });
});
