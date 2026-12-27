import { describe, expect, it } from "vitest";
import { GmailSendLog, type GmailSendLogState } from "@loyalty-interchange/server";
import type { AsyncStateStore } from "@loyalty-interchange/storage";
import { MemoryStateStore } from "./google-fakes.js";

const T0 = new Date("2026-12-01T10:00:00.000Z");
const later = (minutes: number): Date => new Date(T0.getTime() + minutes * 60_000);

async function open(store = new MemoryStateStore<GmailSendLogState>()) {
  return { store, log: await GmailSendLog.create({ store: store as AsyncStateStore<GmailSendLogState> }) };
}

describe("the record of what was handed to Google", () => {
  it("writes down an attempt before it is made, and never allows a sent message twice", async () => {
    const { store, log } = await open();
    expect(await log.begin("m1", "ada", T0)).toBe("send");
    // Already on disk, so a crash right after sending still leaves a trace.
    expect((await store.load())?.state.attempts).toEqual([{ message_id: "m1", member_id: "ada", state: "sending", at: T0.toISOString() }]);
    await log.finish("m1", { kind: "sent", gmail_message_id: "g1", gmail_thread_id: "t1" }, later(1));
    expect(log.decided("m1")).toBe("already_sent");
    expect(log.decided("m2")).toBeUndefined();
    expect(await log.begin("m1", "ada", later(2))).toBe("already_sent");
    expect(log.sentSince(T0)).toBe(1);
    expect(log.lastSentAt()).toBe(later(1).getTime());
  });

  it("allows another try only when Google clearly did not take the message", async () => {
    const { log } = await open();
    await log.begin("m1", "ada", T0);
    await log.finish("m1", { kind: "not_accepted" }, later(1));
    expect(log.sentSince(T0)).toBe(0);
    expect(await log.begin("m1", "ada", later(2))).toBe("send");

    await log.finish("m1", { kind: "unknown" }, later(3));
    expect(await log.begin("m1", "ada", later(4))).toBe("needs_review");
    expect(await log.begin("m1", "ada", later(5))).toBe("needs_review");
    expect(log.needingReview()).toEqual([{ message_id: "m1", member_id: "ada", state: "needs_review", at: later(3).toISOString() }]);
    // Counted against the day's limit, because it may have gone out.
    expect(log.sentSince(T0)).toBe(1);
    expect(log.lastSentAt()).toBe(later(3).getTime());
  });

  it("treats an attempt that was cut off by a restart as unknown", async () => {
    const { store, log } = await open();
    await log.begin("m1", "ada", T0);
    const restarted = (await open(store)).log;
    // Listed straight away, without waiting for anything to try the message again.
    expect(restarted.needingReview()).toEqual([expect.objectContaining({ message_id: "m1", state: "needs_review" })]);
    expect(restarted.decided("m1")).toBe("needs_review");
    expect(await restarted.begin("m1", "ada", later(1))).toBe("needs_review");
    expect(restarted.needingReview()).toHaveLength(1);
    // Two runs of the same job in one process get the same answer, not a second send.
    await restarted.begin("m2", "ben", later(2));
    expect(await restarted.begin("m2", "ben", later(2))).toBe("needs_review");
  });

  it("lets the owner settle a message after looking in the Sent folder", async () => {
    const { log } = await open();
    for (const id of ["m1", "m2"]) {
      await log.begin(id, "ada", T0);
      await log.finish(id, { kind: "unknown" }, T0);
    }
    expect(await log.settle("m1", "sent", later(1))).toBe(true);
    expect(await log.settle("m2", "not_sent", later(1))).toBe(true);
    expect(await log.settle("m3", "sent", later(1))).toBe(false);
    expect(await log.settle("m1", "not_sent", later(1))).toBe(false);
    expect(log.needingReview()).toEqual([]);
    expect(await log.begin("m1", "ada", later(2))).toBe("already_sent");
    expect(await log.begin("m2", "ada", later(2))).toBe("send");
  });

  it("counts a rolling day and forgets finished attempts after a week", async () => {
    const { store, log } = await open();
    for (const [index, id] of ["m1", "m2", "m3"].entries()) {
      await log.begin(id, "ada", later(index * 600));
      await log.finish(id, { kind: "sent", gmail_message_id: `g${index}` }, later(index * 600));
    }
    expect(log.sentSince(later(601))).toBe(1);
    expect(log.sentSince(later(-1))).toBe(3);
    await log.begin("old-unknown", "ada", T0);
    await log.finish("old-unknown", { kind: "unknown" }, T0);
    await log.begin("m9", "ben", later(8 * 24 * 60));
    const kept = (await store.load())?.state.attempts.map(({ message_id }) => message_id);
    // What still needs a look is kept until the owner settles it.
    expect(kept).toEqual(["old-unknown", "m9"]);
  });

  it("removes Gmail's own ids for an erased guest and keeps what the delivery record already holds", async () => {
    const { store, log } = await open();
    for (const [id, member] of [["m1", "gone"], ["m2", "stays"]] as const) {
      await log.begin(id, member, T0);
      await log.finish(id, { kind: "sent", gmail_message_id: `g-${id}`, gmail_thread_id: `t-${id}` }, T0);
    }
    expect(log.holdsDetails("gone")).toBe(true);
    await log.forgetMembers(new Set(["gone"]));
    expect(log.holdsDetails("gone")).toBe(false);
    expect(log.holdsDetails("stays")).toBe(true);
    const saved = (await store.load())?.state.attempts;
    expect(saved).toEqual([
      { message_id: "m1", member_id: "gone", state: "sent", at: T0.toISOString() },
      { message_id: "m2", member_id: "stays", state: "sent", at: T0.toISOString(), gmail_message_id: "g-m2", gmail_thread_id: "t-m2" }
    ]);
    // Still not sent twice, and still counted.
    expect(await log.begin("m1", "gone", later(1))).toBe("already_sent");
    expect(log.sentSince(T0)).toBe(2);
    const saves = store.saves;
    await log.forgetMembers(new Set(["gone", "nobody"]));
    expect(store.saves).toBe(saves);
  });

  it("says so when an erasure could not be saved, and finishes it on the next try", async () => {
    const { store, log } = await open();
    await log.begin("m1", "gone", T0);
    await log.finish("m1", { kind: "sent", gmail_message_id: "g1" }, T0);
    store.failNextSave = true;
    await expect(log.forgetMembers(new Set(["gone"]))).rejects.toThrow("disk full");
    expect(log.holdsDetails("gone")).toBe(true);
    await log.forgetMembers(new Set(["gone"]));
    expect(log.holdsDetails("gone")).toBe(false);
    expect(JSON.stringify((await store.load())?.state)).not.toContain("g1");
  });

  describe("when a guest is erased while their message is being sent", () => {
    const sent = { kind: "sent", gmail_message_id: "g1", gmail_thread_id: "t1" } as const;

    it("is not finished until the attempt ends, and then stores nothing that links to them", async () => {
      const { store, log } = await open();
      await log.begin("m1", "gone", T0);
      await log.forgetMembers(new Set(["gone"]));
      expect(log.holdsDetails("gone")).toBe(true);
      expect(log.holdsDetails("stays")).toBe(false);
      await log.finish("m1", sent, later(1));
      expect(log.holdsDetails("gone")).toBe(false);
      expect((await store.load())?.state.attempts).toEqual([{ message_id: "m1", member_id: "gone", state: "sent", at: later(1).toISOString() }]);
      expect(log.decided("m1")).toBe("already_sent");
    });

    it("stores nothing when the erasure itself could not be saved", async () => {
      const { store, log } = await open();
      await log.begin("m0", "gone", T0);
      await log.finish("m0", { kind: "sent", gmail_message_id: "g0" }, T0);
      await log.begin("m1", "gone", T0);
      store.failNextSave = true;
      await expect(log.forgetMembers(new Set(["gone"]))).rejects.toThrow("disk full");
      await log.finish("m1", sent, later(1));
      expect(log.holdsDetails("gone")).toBe(true);
      expect(JSON.stringify((await store.load())?.state)).not.toMatch(/g1|t1/);
      await log.forgetMembers(new Set(["gone"]));
      expect(log.holdsDetails("gone")).toBe(false);
      expect(JSON.stringify((await store.load())?.state)).not.toMatch(/g0/);
    });

    it("stores nothing when the end of the attempt could not be saved", async () => {
      const { store, log } = await open();
      await log.begin("m1", "gone", T0);
      await log.forgetMembers(new Set(["gone"]));
      store.failNextSave = true;
      await log.finish("m1", sent, later(1));
      expect(log.holdsDetails("gone")).toBe(false);
      await log.begin("m2", "stays", later(2));
      expect(JSON.stringify((await store.load())?.state)).not.toMatch(/g1|t1/);
    });

    it("keeps two overlapping erasures apart", async () => {
      const { store, log } = await open();
      await log.begin("m0", "first", T0);
      await log.finish("m0", { kind: "sent", gmail_message_id: "g0" }, T0);
      await log.begin("m1", "second", T0);
      const saving = store.holdNextSave();
      const first = log.forgetMembers(new Set(["first"]));
      await saving.started;
      const second = log.forgetMembers(new Set(["second"]));
      const finished = log.finish("m1", sent, later(1));
      // Being saved is not saved.
      expect(log.holdsDetails("first")).toBe(true);
      expect(log.holdsDetails("second")).toBe(true);
      saving.release();
      await Promise.all([first, second, finished]);
      expect(log.holdsDetails("first")).toBe(false);
      expect(log.holdsDetails("second")).toBe(false);
      expect(JSON.stringify((await store.load())?.state)).not.toMatch(/g0|g1|t1/);
    });
  });

  it("does not let a message go when the attempt cannot be written down first", async () => {
    const { store, log } = await open();
    store.failNextSave = true;
    await expect(log.begin("m1", "ada", T0)).rejects.toThrow("disk full");
    expect(await log.begin("m1", "ada", later(1))).toBe("send");

    // A sent message stays sent in memory even if that could not be saved; on disk it is still an open attempt.
    store.failNextSave = true;
    await log.finish("m1", { kind: "sent", gmail_message_id: "g1" }, later(2));
    expect(await log.begin("m1", "ada", later(3))).toBe("already_sent");
    expect((await open(store)).log.needingReview()).toHaveLength(1);
    expect(await (await open(store)).log.begin("m1", "ada", later(3))).toBe("needs_review");
    await log.finish("unknown-id", { kind: "sent" }, later(4));
  });

  it("refuses a stored record it does not understand", async () => {
    const store = new MemoryStateStore<GmailSendLogState>();
    await store.save({ version: 2, attempts: [] } as unknown as GmailSendLogState);
    await expect(open(store)).rejects.toThrow(/incompatible/);
  });
});
