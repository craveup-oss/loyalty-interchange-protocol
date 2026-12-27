import { describe, expect, it } from "vitest";
import { copySqliteDatabase } from "@loyalty-interchange/storage-sqlite";
import { createBackup, createBackupService } from "@loyalty-interchange/server";
import { MINUTE_MS, useBackupHarness } from "./backup-harness.js";

const h = useBackupHarness();

describe("nightly schedule", () => {
  it("does nothing until started, and nothing after it is stopped", async () => {
    const backups = h.service();
    expect(h.liveTimers()).toEqual([]);
    backups.start();
    backups.start();
    expect(h.liveTimers()).toHaveLength(1);
    await backups.stop();
    expect(h.liveTimers()).toEqual([]);
  });

  it("catches up shortly after start when last night's backup was missed", async () => {
    await createBackup(h.layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const backups = h.service();
    backups.start();
    expect(backups.status().next_run_at).toBe(new Date(h.clock.getTime() + MINUTE_MS).toISOString());

    const ranAt = await h.fireNextTimer(backups);
    expect(ranAt).toEqual(new Date(2026, 11, 26, 10, 1, 0));
    expect(backups.list()[0]).toMatchObject({ created_at: ranAt.toISOString(), verified: true });
    expect(h.liveTimers()).toEqual([new Date(2026, 11, 27, 3, 0, 0).getTime()]);
  });

  it("makes the first backup shortly after the first start", async () => {
    const backups = h.service();
    backups.start();
    await h.fireNextTimer(backups);
    expect(backups.list()).toHaveLength(1);
  });

  it("waits for 03:00 when last night's backup exists, then runs every night", async () => {
    await createBackup(h.layout, { now: new Date(2026, 11, 26, 3, 0, 0) });
    const backups = h.service();
    backups.start();
    expect(h.liveTimers()).toEqual([new Date(2026, 11, 27, 3, 0, 0).getTime()]);

    expect(await h.fireNextTimer(backups)).toEqual(new Date(2026, 11, 27, 3, 0, 0));
    expect(await h.fireNextTimer(backups)).toEqual(new Date(2026, 11, 28, 3, 0, 0));
    expect(backups.list().map((backup) => backup.created_at)).toEqual([
      new Date(2026, 11, 28, 3, 0, 0).toISOString(),
      new Date(2026, 11, 27, 3, 0, 0).toISOString(),
      new Date(2026, 11, 26, 3, 0, 0).toISOString()
    ]);
  });

  it("does not catch up when a backup was made by hand since 03:00", async () => {
    await createBackup(h.layout, { now: new Date(2026, 11, 26, 8, 0, 0) });
    const backups = h.service();
    backups.start();
    expect(h.liveTimers()).toEqual([new Date(2026, 11, 27, 3, 0, 0).getTime()]);
  });

  it("waits out a timer that fires early instead of backing up twice", async () => {
    await createBackup(h.layout, { now: new Date(2026, 11, 26, 3, 0, 0) });
    const backups = h.service();
    backups.start();
    const [timer] = h.pending;
    timer!.cancelled = true;
    h.clock = new Date(2026, 11, 27, 2, 59, 59);
    timer!.run();
    await backups.idle();
    expect(backups.list()).toHaveLength(1);
    expect(h.liveTimers()).toEqual([new Date(2026, 11, 27, 3, 0, 0).getTime()]);
  });

  it("keeps the schedule going after a failed night", async () => {
    await createBackup(h.layout, { now: new Date(2026, 11, 26, 3, 0, 0) });
    let fail = true;
    const backups = h.service({
      copy: async (source, destination) => {
        if (fail) throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
        await copySqliteDatabase(source, destination);
      }
    });
    backups.start();
    await h.fireNextTimer(backups);
    expect(backups.status()).toMatchObject({
      state: "needs_attention",
      next_run_at: new Date(2026, 11, 28, 3, 0, 0).toISOString()
    });
    fail = false;
    await h.fireNextTimer(backups);
    expect(backups.status().state).toBe("ok");
  });

  it("forgets the schedule when stopped during a nightly backup", async () => {
    await createBackup(h.layout, { now: new Date(2026, 11, 26, 3, 0, 0) });
    const backups = h.service();
    backups.start();
    const [timer] = h.pending;
    timer!.cancelled = true;
    h.clock = new Date(2026, 11, 27, 3, 0, 0);
    timer!.run();
    await backups.stop();
    expect(backups.list()).toHaveLength(2);
    expect(h.liveTimers()).toEqual([]);
    expect(backups.status().next_run_at).toBeUndefined();
  });

  it("stops and restarts the schedule when nightly backups are switched off and on", async () => {
    await createBackup(h.layout, { now: new Date(2026, 11, 26, 3, 0, 0) });
    const backups = h.service();
    backups.start();
    backups.updateSettings({ nightly: false });
    expect(h.liveTimers()).toEqual([]);
    expect(backups.status()).toMatchObject({ state: "off", headline: "Nightly backup off" });
    expect(backups.status().next_run_at).toBeUndefined();
    backups.updateSettings({ nightly: true });
    expect(h.liveTimers()).toEqual([new Date(2026, 11, 27, 3, 0, 0).getTime()]);

    const idle = h.service({ settings: { nightly: false } });
    idle.start();
    expect(h.liveTimers()).toHaveLength(1);
  });

  it("uses real timers that never keep the server alive", async () => {
    await createBackup(h.layout, { now: new Date() });
    const backups = createBackupService({ storage: { driver: "sqlite", location: h.databasePath, persistent: true } });
    backups.start();
    try {
      expect(Date.parse(backups.status().next_run_at!)).toBeGreaterThan(Date.now());
    } finally {
      await backups.stop();
    }
    expect(backups.status().next_run_at).toBeUndefined();
  });
});

