import { afterEach, describe, expect, it, vi } from "vitest";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import type { AsyncStateStore } from "@loyalty-interchange/storage";
import {
  CampaignService,
  EngagementService,
  type CampaignState,
  type EngagementState,
  type MessageJob,
  type MessagingConnectorAdapter
} from "@loyalty-interchange/server";
import { makeEnroll, makeProgram } from "../fixtures.js";

/** Keeps the last saved state as text. One save can be held, fail, or fail after it was stored. */
class MemoryStore {
  public saved = "";
  public fail = false;
  public failAfterStoring = false;
  public hold = false;
  public release: (() => void) | undefined;
  public reject: ((error: Error) => void) | undefined;
  public beforeSave: (() => void) | undefined;
  private revision = 0;
  public readonly load = async () => undefined;
  public readonly clear = async () => undefined;
  public readonly close = async () => undefined;
  public readonly save = async (state: unknown): Promise<number> => {
    this.beforeSave?.();
    if (this.hold) {
      this.hold = false;
      await new Promise<void>((resolve, reject) => {
        this.release = resolve;
        this.reject = reject;
      });
    }
    if (this.fail) {
      this.fail = false;
      throw new Error("disk full");
    }
    this.saved = JSON.stringify(state);
    this.revision += 1;
    if (this.failAfterStoring) {
      this.failAfterStoring = false;
      throw new Error("connection lost");
    }
    return this.revision;
  };
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
const row = (status: string, attempts: number, more: Record<string, unknown> = {}) => ({
  delivery_id: expect.any(String), member_id: "gone", status, attempts, ...more
});
const forgotten = (attempts: number) => row("skipped", attempts, { error: "member_erased" });

async function open(deliver: MessagingConnectorAdapter["deliver"] = async () => undefined) {
  const engine = new LoyaltyEngine(makeProgram());
  for (const id of ["gone", "stays"]) {
    const enrollment = makeEnroll(`erase-${id}`);
    enrollment.member_id = id;
    enrollment.identity.value = id;
    enrollment.attributes = { email: `${id}@example.test`, marketing_consent: true };
    engine.enroll(enrollment);
  }
  const campaigns = await CampaignService.create({
    store: new MemoryStore() as unknown as AsyncStateStore<CampaignState>, engine, persistEngine: () => undefined
  });
  await campaigns.upsertSegment({ segment_id: "solo", name: "One", member_ids: ["gone"] });
  await campaigns.upsertSegment({ segment_id: "pair", name: "Two", member_ids: ["gone", "stays"] });
  await campaigns.upsertSegment({ segment_id: "nobody", name: "Nobody", rules: { tier_ids: ["no-such-tier"] } });
  const store = new MemoryStore();
  const engagement = await EngagementService.create({
    store: store as unknown as AsyncStateStore<EngagementState>, engine, campaigns, schedulerIntervalMs: false,
    adapters: [{ type: "recording", deliver }]
  });
  await engagement.upsertConnector({ connector_id: "crm", name: "CRM", type: "recording", configuration: {}, secret: "sixteen-byte-secret" });
  const queue = (segment: string, purpose: MessageJob["purpose"] = "transactional") => engagement.enqueue({
    idempotency_key: segment, connector_id: "crm", segment_id: segment, template_id: "hello", content: { text: `Dear ${segment}` }, purpose
  });
  const job = (segment: string) => engagement.snapshot().jobs.find(({ segment_id }) => segment_id === segment)!;
  const erase = async (id = "gone") => {
    engine.eraseMember(id);
    await engagement.forgetMembers(new Set([id]));
  };
  return { engine, engagement, store, queue, job, erase };
}

describe("erasing a guest from message jobs", () => {
  afterEach(() => { vi.useRealTimers(); });

  describe("what is reported as finished", () => {
    it("leaves the erasure unfinished when it cannot be saved, and keeps another guest's delivery", async () => {
      const { engine, engagement, store, queue, job } = await open(async ({ delivery }) => {
        if (delivery.member.member_id === "gone") throw new Error("No inbox for gone@example.test");
      });
      await engagement.runJob((await queue("pair")).job_id);
      engine.eraseMember("gone");
      store.fail = true;
      await expect(engagement.forgetMembers(new Set(["gone"]))).rejects.toThrow("disk full");
      expect(engagement.holdsDetails("gone")).toBe(true);
      expect(store.saved).toContain("gone@example.test");

      await engagement.forgetMembers(new Set(["gone"]));
      expect(engagement.holdsDetails("gone")).toBe(false);
      expect(store.saved).not.toContain("gone@example.test");
      expect(job("pair")).toMatchObject({
        content: { text: "Dear pair" }, status: "completed", completed_at: expect.any(String),
        deliveries: [forgotten(1), expect.objectContaining({ member_id: "stays", status: "delivered" })]
      });
    });

    it("does not report an erasure as finished while it is still being saved, and saves overlapping ones", async () => {
      const { engine, engagement, store, queue } = await open();
      await queue("solo");
      await queue("pair");
      engine.eraseMember("gone");
      store.hold = true;
      const first = engagement.forgetMembers(new Set(["gone"]));
      const failed = expect(first).rejects.toThrow("disk full");
      await pause();
      expect(engagement.holdsDetails("gone")).toBe(true);
      let repeated = false;
      const second = engagement.forgetMembers(new Set(["gone"])).then(() => { repeated = true; });
      engine.eraseMember("stays");
      const other = engagement.forgetMembers(new Set(["stays"]));
      await pause();
      expect(repeated).toBe(false);
      expect(store.saved).toMatch(/Dear solo/);

      store.reject!(new Error("disk full"));
      await failed;
      await Promise.all([second, other]);
      expect(store.saved).not.toMatch(/Dear/);
      expect(engagement.holdsDetails("gone") || engagement.holdsDetails("stays")).toBe(false);
    });

    it("is not finished while an earlier save still carries the guest's words, or when its own save then fails", async () => {
      const { engine, engagement, store, queue } = await open();
      store.hold = true;
      const queued = queue("solo");
      await pause();
      const landEarlierSave = store.release!;
      engine.eraseMember("gone");
      const erasing = engagement.forgetMembers(new Set(["gone"])).then(() => "saved", (error: Error) => error.message);
      await pause();
      expect(store.saved).not.toMatch(/Dear solo/);
      expect(engagement.holdsDetails("gone")).toBe(true);

      store.hold = true;
      landEarlierSave();
      await queued;
      await pause();
      expect(store.saved).toMatch(/Dear solo/);
      expect(engagement.holdsDetails("gone")).toBe(true);

      store.reject!(new Error("disk full"));
      expect(await erasing).toBe("disk full");
      expect(store.saved).toMatch(/Dear solo/);
      expect(engagement.holdsDetails("gone")).toBe(true);

      await engagement.forgetMembers(new Set(["gone"]));
      expect(store.saved).not.toMatch(/Dear solo/);
      expect(engagement.holdsDetails("gone")).toBe(false);
    });

    it("is not finished after a save that reported failure but may have been stored", async () => {
      const { engine, engagement, store, queue } = await open();
      store.failAfterStoring = true;
      await expect(queue("solo")).rejects.toThrow("connection lost");
      engine.eraseMember("gone");
      store.fail = true;
      await expect(engagement.forgetMembers(new Set(["gone"]))).rejects.toThrow("disk full");
      expect(store.saved).toMatch(/Dear solo/);
      expect(engagement.holdsDetails("gone")).toBe(true);

      await engagement.forgetMembers(new Set(["gone"]));
      expect(store.saved).not.toMatch(/Dear solo/);
      expect(engagement.holdsDetails("gone")).toBe(false);
    });
  });

  describe("a guest whose erase is not saved yet", () => {
    it("waits without sending or changing the job, then sends if the erase did not go through", async () => {
      const sent: string[] = [];
      const { engine, engagement, queue, job } = await open(async ({ delivery }) => { sent.push(delivery.member.member_id); });
      const solo = await queue("solo");
      await queue("pair", "marketing");
      const committed = engine.exportState();
      // The member record changes in memory before the erase is saved, and the save can fail.
      engine.eraseMember("gone");

      expect(await engagement.runDueJobs()).toBe(1);
      expect(sent).toEqual(["stays"]);
      expect(job("pair")).toMatchObject({ content: { text: "Dear pair" }, status: "partial" });
      expect(job("pair").deliveries).toEqual([row("pending", 0), expect.objectContaining({ member_id: "stays", status: "delivered" })]);
      expect(job("solo")).toMatchObject({ content: { text: "Dear solo" }, status: "queued", deliveries: [row("pending", 0)] });
      // Nothing is due while she waits, and a run by hand ends too.
      expect(await engagement.runDueJobs()).toBe(0);
      expect((await engagement.runJob(solo.job_id)).status).toBe("queued");
      expect(sent).toEqual(["stays"]);

      engine.replaceState(committed);
      expect((await queue("solo")).job_id).toBe(solo.job_id);
      expect(await engagement.runDueJobs()).toBe(2);
      expect(sent).toEqual(["stays", "gone", "gone"]);
      expect(job("solo")).toMatchObject({ content: { text: "Dear solo" }, status: "completed", deliveries: [row("delivered", 1, { delivered_at: expect.any(String) })] });
      expect(job("pair").status).toBe("completed");
    });

    it("settles what waited once the erase is saved, and leaves a job without recipients alone", async () => {
      const sent: string[] = [];
      const { engine, engagement, store, queue, job, erase } = await open(async ({ delivery }) => { sent.push(delivery.member.member_id); });
      await queue("nobody");
      await queue("solo");
      const pair = await queue("pair");
      // The erase lands while the run is being saved.
      store.beforeSave = () => {
        store.beforeSave = undefined;
        engine.eraseMember("gone");
      };
      expect((await engagement.runJob(pair.job_id)).status).toBe("partial");
      expect(sent).toEqual(["stays"]);
      expect(job("pair").deliveries[0]).toEqual(row("pending", 0));
      expect(engagement.holdsDetails("gone")).toBe(true);

      await erase();
      expect(job("solo")).toMatchObject({ content: {}, status: "completed", deliveries: [forgotten(0)] });
      expect(job("pair")).toMatchObject({ content: { text: "Dear pair" }, status: "completed" });
      expect(job("pair").deliveries[0]).toEqual(forgotten(0));
      expect(job("nobody")).toMatchObject({ content: { text: "Dear nobody" }, deliveries: [] });
      expect(await engagement.runDueJobs()).toBe(0);
      expect(sent).toEqual(["stays"]);
      expect(engagement.holdsDetails("gone")).toBe(false);
    });
  });

  describe("a message already handed to the connector", () => {
    it("is recorded as sent, not skipped, and the erasure is finished only once the connector answers", async () => {
      let answer: (() => void) | undefined;
      const { engagement, store, queue, job, erase } = await open(() => new Promise((resolve) => { answer = resolve; }));
      const sending = engagement.runJob((await queue("solo")).job_id);
      await pause();
      await erase();
      expect(job("solo")).toMatchObject({ content: {}, status: "running" });
      expect(job("solo").deliveries).toEqual([row("pending", 0)]);
      expect(store.saved).not.toMatch(/Dear solo/);
      expect(engagement.holdsDetails("gone")).toBe(true);

      answer!();
      expect(await sending).toMatchObject({ content: {}, status: "completed" });
      expect(job("solo").deliveries).toEqual([row("delivered", 1, { delivered_at: expect.any(String) })]);
      expect(store.saved).not.toMatch(/Dear solo/);
      expect(engagement.holdsDetails("gone")).toBe(false);
    });

    it("is handed over once when two runs of the job overlap, and stays in flight until the connector answers", async () => {
      const answers: Array<() => void> = [];
      const { engagement, queue, job, erase } = await open(() => new Promise((resolve) => { answers.push(resolve); }));
      const queued = await queue("solo");
      const first = engagement.runJob(queued.job_id);
      const second = engagement.runJob(queued.job_id);
      await pause();
      expect(answers).toHaveLength(1);
      await erase();
      expect(engagement.holdsDetails("gone")).toBe(true);

      answers[0]!();
      expect((await first).status).toBe("completed");
      expect(await second).toEqual(await first);
      expect(job("solo").deliveries).toEqual([row("delivered", 1, { delivered_at: expect.any(String) })]);
      expect(engagement.holdsDetails("gone")).toBe(false);
    });

    it("goes to each of two recipients once when two runs of the job overlap", async () => {
      const sent: string[] = [];
      const answers: Array<() => void> = [];
      const { engagement, queue, job } = await open(({ delivery }) => new Promise((resolve) => {
        sent.push(delivery.member.member_id);
        answers.push(resolve);
      }));
      const queued = await queue("pair");
      let ended = false;
      const both = Promise.all([engagement.runJob(queued.job_id), engagement.runJob(queued.job_id)]).finally(() => { ended = true; });
      while (!ended) {
        await pause();
        for (const answer of answers.splice(0)) answer();
      }
      const [first, second] = await both;
      expect(second).toEqual(first);
      expect([...sent].sort()).toEqual(["gone", "stays"]);
      expect(job("pair")).toMatchObject({ status: "completed" });
      expect(job("pair").deliveries).toEqual([
        row("delivered", 1, { delivered_at: expect.any(String) }),
        row("delivered", 1, { member_id: "stays", delivered_at: expect.any(String) })
      ]);

      await engagement.runJob(queued.job_id);
      expect(await engagement.runDueJobs()).toBe(0);
      expect(sent).toHaveLength(2);
    });

    it("keeps another recipient's erasure when the message that was out is recorded", async () => {
      const sent: string[] = [];
      let answer: (() => void) | undefined;
      const { engagement, queue, job, erase } = await open(({ delivery }) => new Promise((resolve) => {
        sent.push(delivery.member.member_id);
        answer = resolve;
      }));
      const running = engagement.runJob((await queue("pair")).job_id);
      await pause();
      await erase("stays");
      answer!();
      expect((await running).status).toBe("completed");
      expect(sent).toEqual(["gone"]);
      expect(job("pair").deliveries).toEqual([
        row("delivered", 1, { delivered_at: expect.any(String) }),
        row("skipped", 0, { member_id: "stays", error: "member_erased" })
      ]);
    });

    it("does not keep what the connector says when it refuses after the erasure", async () => {
      let refuse: (() => void) | undefined;
      const { engagement, store, queue, job, erase } = await open(({ delivery }) => new Promise((_resolve, reject) => {
        refuse = () => reject(new Error(`No inbox for ${String(delivery.member.attributes?.["email"])}`));
      }));
      const sending = engagement.runJob((await queue("solo")).job_id);
      await pause();
      await erase();
      refuse!();
      expect(await sending).toMatchObject({ content: {}, status: "completed", deliveries: [forgotten(1)] });
      expect(job("solo").deliveries).toEqual([forgotten(1)]);
      expect(store.saved).not.toMatch(/gone@example|Dear solo/);
      expect(engagement.holdsDetails("gone")).toBe(false);
    });

    it("loses an earlier attempt's error text while the next attempt is still going out", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      let answer: (() => void) | undefined;
      const { engagement, store, queue, job, erase } = await open(({ delivery }) => answer
        ? new Promise((resolve) => { answer = resolve; })
        : new Promise((_resolve, reject) => {
            answer = () => undefined;
            reject(new Error(`No inbox for ${String(delivery.member.attributes?.["email"])}`));
          }));
      const queued = await queue("solo");
      await engagement.runJob(queued.job_id);
      expect(store.saved).toContain("No inbox for gone@example.test");
      vi.setSystemTime(Date.now() + 2_000);
      const retrying = engagement.runJob(queued.job_id);
      await pause();

      await erase();
      expect(job("solo").deliveries).toEqual([row("failed", 1)]);
      expect(store.saved).not.toMatch(/gone@example|Dear solo/);
      answer!();
      await retrying;
      expect(job("solo").deliveries).toEqual([row("delivered", 2, { delivered_at: expect.any(String) })]);
    });
  });

  describe("the job's status", () => {
    it("stays running, so no second run resends to another guest whose message is going out", async () => {
      const sent: string[] = [];
      let answer: (() => void) | undefined;
      const { engagement, queue, job, erase } = await open(({ delivery }) => {
        sent.push(delivery.member.member_id);
        if (delivery.member.member_id === "gone") return Promise.reject(new Error("No inbox"));
        return answer ? Promise.resolve() : new Promise((resolve) => { answer = resolve; });
      });
      const running = engagement.runJob((await queue("pair")).job_id);
      await pause();
      await erase();
      expect(job("pair")).toMatchObject({ status: "running", deliveries: [forgotten(1), expect.objectContaining({ status: "pending" })] });
      expect(await engagement.runDueJobs()).toBe(0);

      answer!();
      expect((await running).status).toBe("completed");
      expect(sent).toEqual(["gone", "stays"]);
    });

    it("stays failed when the only recipient is erased after every attempt failed", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { engagement, store, queue, job, erase } = await open(async () => { throw new Error("No inbox for gone@example.test"); });
      const queued = await queue("solo");
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await engagement.runJob(queued.job_id);
        vi.setSystemTime(Date.now() + 61_000);
      }
      expect(job("solo")).toMatchObject({ status: "failed", deliveries: [expect.objectContaining({ attempts: 5 })] });
      const failedAt = job("solo").completed_at;

      await erase();
      expect(job("solo")).toMatchObject({ content: {}, status: "failed", completed_at: failedAt, deliveries: [forgotten(5)] });
      expect(store.saved).not.toMatch(/gone@example|Dear solo/);
    });
  });
});
