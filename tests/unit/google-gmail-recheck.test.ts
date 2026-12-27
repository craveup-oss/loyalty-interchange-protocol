import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUnsubscribeToken, googleSigningKey, handleUnsubscribeRequest, type MessageJob } from "@loyalty-interchange/server";
import { gmailHarness, headersOf, type GmailHarness } from "./google-gmail-harness.js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("what changed while a message was waiting to go out", () => {
  let harness: GmailHarness;

  beforeEach(async () => {
    harness = await gmailHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  const optOut = async (): Promise<void> => {
    const token = createUnsubscribeToken(await googleSigningKey(harness.secrets), "ada");
    const answer = await handleUnsubscribeRequest({ method: "POST", token, secrets: harness.secrets, consent: harness.customers });
    expect(answer.status).toBe(200);
  };
  const erase = async (): Promise<void> => {
    harness.engine.eraseMember("ada");
    const erased = new Set(["ada"]);
    for (const service of [harness.customers, harness.engagement, harness.log]) await service.forgetMembers(erased);
  };
  const move = async (): Promise<void> => {
    await harness.customers.upsertProfile({ member_id: "ada", email: "ada.new@example.test" });
  };
  const switchAccount = async (): Promise<void> => {
    harness.google.accountEmail = "manager@example.test";
    await harness.connect();
  };
  /** Google is asked to end the access and does not answer until the test is over. */
  const disconnectPending = async (): Promise<() => Promise<void>> => {
    const paused = harness.google.pause("/revoke");
    const disconnecting = harness.connection.disconnect();
    await paused.reached;
    return async () => {
      paused.resume();
      await disconnecting;
    };
  };
  const disconnectUnreachable = async (): Promise<void> => {
    harness.revokeUnreachable(true);
    expect(await harness.connection.disconnect()).toMatchObject({ revoked: false });
  };

  /** Ada's message is written and waits for the spacing. */
  const duringSpacing = async (change: () => Promise<void | (() => Promise<void>)>): Promise<MessageJob> => {
    await harness.send({ segment: "cy-only", purpose: "transactional" });
    const sleeping = harness.holdNextSleep();
    const running = harness.send({ segment: "ada-only" });
    await sleeping.started;
    const cleanUp = await change();
    sleeping.release();
    const job = await running;
    await cleanUp?.();
    return job;
  };
  /** Ada's message is handed over and waits behind one to Cy. */
  const whileQueued = async (change: () => Promise<void | (() => Promise<void>)>): Promise<MessageJob> => {
    await harness.send({ segment: "cy-only", purpose: "transactional" });
    const sleeping = harness.holdNextSleep();
    const first = harness.send({ segment: "cy-only", purpose: "transactional" });
    await sleeping.started;
    const second = harness.send({ segment: "ada-only" });
    await settle();
    const cleanUp = await change();
    sleeping.release();
    await first;
    // A sign-in that ended while Google is still being asked may hold the queue until Google answers.
    await cleanUp?.();
    return second;
  };
  const sentTo = (name: string): string[] => harness.google.sent
    .map(({ raw }) => headersOf(raw).get("to")!).filter((to) => to.includes(name));

  const connectionEnded = { status: "failed", attempts: 1, error: expect.stringMatching(/mail account/) };
  const cases = [
    ["the guest unsubscribed", optOut, { status: "skipped", attempts: 0, error: "marketing_consent_required" }],
    ["the guest was erased", erase, { status: "skipped", attempts: 0, error: "member_erased" }],
    ["the mail account was disconnected and Google has not answered yet", disconnectPending, connectionEnded],
    ["the mail account was disconnected and Google cannot be reached", disconnectUnreachable, connectionEnded]
  ] as const;

  for (const [title, change, expected] of cases) {
    it(`during the spacing wait: sends nothing when ${title}`, async () => {
      const job = await duringSpacing(change);
      expect(job.deliveries[0]).toMatchObject(expected);
      expect(sentTo("ada")).toEqual([]);
      expect(harness.log.needingReview()).toEqual([]);
      expect(harness.log.holdsDetails("ada")).toBe(false);
    });

    it(`while queued behind another send: sends nothing when ${title}`, async () => {
      const job = await whileQueued(change);
      expect(job.deliveries[0]).toMatchObject(expected);
      expect(sentTo("ada")).toEqual([]);
      expect(harness.log.holdsDetails("ada")).toBe(false);
    });
  }

  it("during the spacing wait: does not send to an address that is no longer the guest's", async () => {
    const job = await duringSpacing(move);
    expect(job.deliveries[0]).toMatchObject({ status: "failed", attempts: 1, error: expect.stringMatching(/address changed/) });
    expect(job.deliveries[0]!.error).not.toMatch(/example\.test/);
    expect(sentTo("ada")).toEqual([]);
  });

  it("while queued behind another send: uses the new address only", async () => {
    const job = await whileQueued(move);
    expect(job.deliveries[0]).toMatchObject({ status: "delivered" });
    expect(sentTo("ada")).toEqual(["\"Ada Lovelace\" <ada.new@example.test>"]);
  });

  it("during the spacing wait: never sends mail written for one account from another", async () => {
    const job = await duringSpacing(switchAccount);
    expect(job.deliveries[0]).toMatchObject(connectionEnded);
    expect(sentTo("ada")).toEqual([]);
  });

  it("while queued behind another send: writes the message for the account connected now", async () => {
    await whileQueued(switchAccount);
    expect(sentTo("ada")).toHaveLength(1);
    const ada = harness.google.sent.find(({ raw }) => headersOf(raw).get("to")!.includes("ada"))!;
    expect(headersOf(ada.raw).get("from")).toBe("\"Corner Bistro\" <manager@example.test>");
  });

  it("leaves the message waiting when the guest looks erased and the erase is not saved yet", async () => {
    const job = await duringSpacing(async () => { harness.engine.eraseMember("ada"); });
    expect(job).toMatchObject({ status: "queued", deliveries: [{ status: "pending", attempts: 0 }] });
    expect(job.deliveries[0]).not.toHaveProperty("error");
    expect(sentTo("ada")).toEqual([]);
    await harness.engagement.forgetMembers(new Set(["ada"]));
    expect(harness.engagement.snapshot().jobs[0]!.deliveries[0]).toMatchObject({ status: "skipped", error: "member_erased" });
  });

  it("still sends a message the guest asked for after they opt out of marketing", async () => {
    await harness.send({ segment: "cy-only", purpose: "transactional" });
    const sleeping = harness.holdNextSleep();
    const running = harness.send({ segment: "ada-only", purpose: "transactional" });
    await sleeping.started;
    await optOut();
    sleeping.release();
    expect((await running).status).toBe("completed");
  });

  it("checks once more after the attempt is written down, however long that takes", async () => {
    const saving = harness.logStore.holdNextSave();
    const running = harness.send({ segment: "ada-only" });
    await saving.started;
    await optOut();
    saving.release();
    expect((await running).deliveries[0]).toMatchObject({ status: "skipped", error: "marketing_consent_required" });
    expect(harness.google.requests.send).toBe(0);
    // Nothing went out, so nothing needs a look and nothing counts against the day.
    expect(harness.log.needingReview()).toEqual([]);
    expect(harness.log.sentSince(new Date(0))).toBe(0);
  });

  it("checks again before the second try when Google says the access ran out", async () => {
    harness.google.expireAccessTokens();
    const paused = harness.google.pause("/token");
    const running = harness.send({ segment: "ada-only" });
    await paused.reached;
    await optOut();
    paused.resume();
    expect((await running).deliveries[0]).toMatchObject({ status: "skipped", error: "marketing_consent_required" });
    expect(harness.google.requests.send).toBe(1);
    expect(harness.google.sent).toEqual([]);
    expect(harness.log.needingReview()).toEqual([]);
  });

  it("checks again after renewing the access, before anything is written down", async () => {
    const begin = vi.spyOn(harness.log, "begin");
    const paused = harness.google.pause("/token");
    const running = duringSpacing(async () => { harness.clock.now += 2 * 3600_000; });
    await paused.reached;
    expect(begin).toHaveBeenCalledTimes(1);
    await optOut();
    paused.resume();
    expect((await running).deliveries[0]).toMatchObject({ status: "skipped", error: "marketing_consent_required" });
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it("gets fresh access after a wait that outlasted the old one", async () => {
    const job = await duringSpacing(async () => { harness.clock.now += 2 * 3600_000; });
    expect(job.status).toBe("completed");
    expect(harness.google.requests).toMatchObject({ refresh: 1, send: 2 });
  });
});
