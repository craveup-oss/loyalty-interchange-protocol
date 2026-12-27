import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStateStore, copySqliteDatabase } from "@loyalty-interchange/storage-sqlite";
import {
  BackupError,
  DEFAULT_BACKUP_SETTINGS,
  backupLayout,
  backupSettings,
  createBackup,
  createBackupService,
  describeBackups,
  lastNightlyRun,
  nextNightlyRun,
  type BackupLayout,
  type BackupRecord,
  type BackupService,
  type BackupTimers
} from "@loyalty-interchange/server";

const MINUTE_MS = 60_000;

let directory: string;
let databasePath: string;
let layout: BackupLayout;
let clock: Date;
let pending: Array<{ run: () => void; at: number; cancelled: boolean }>;
let services: BackupService[];

const timers: BackupTimers = {
  set: (run, delayMs) => {
    const timer = { run, at: clock.getTime() + delayMs, cancelled: false };
    pending.push(timer);
    return timer;
  },
  clear: (handle) => { (handle as { cancelled: boolean }).cancelled = true; }
};

/** Moves the clock to the next live timer and runs it, then lets the backup settle. */
async function fireNextTimer(service: BackupService): Promise<Date> {
  const next = pending.filter((timer) => !timer.cancelled).sort((left, right) => left.at - right.at)[0];
  if (!next) throw new Error("No timer is waiting");
  next.cancelled = true;
  clock = new Date(Math.max(clock.getTime(), next.at));
  next.run();
  await service.idle();
  return clock;
}

const liveTimers = (): number[] => pending.filter((timer) => !timer.cancelled).map((timer) => timer.at);

function service(options: Partial<Parameters<typeof createBackupService>[0]> = {}): BackupService {
  const created = createBackupService({
    storage: { driver: "sqlite", location: databasePath, persistent: true },
    now: () => clock,
    timers,
    ...options
  });
  services.push(created);
  return created;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "lip-backup-service-"));
  databasePath = join(directory, "reference.db");
  const store = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
  store.save("first");
  store.close();
  layout = backupLayout(databasePath);
  clock = new Date(2026, 11, 26, 10, 0, 0);
  pending = [];
  services = [];
});
afterEach(async () => {
  await Promise.all(services.map((created) => created.stop()));
  rmSync(directory, { recursive: true, force: true });
});

describe("nightly times", () => {
  it("finds the 03:00 before and after any moment, in server time", () => {
    expect(lastNightlyRun(new Date(2026, 11, 26, 10, 0, 0))).toEqual(new Date(2026, 11, 26, 3, 0, 0));
    expect(lastNightlyRun(new Date(2026, 11, 26, 2, 59, 59))).toEqual(new Date(2026, 11, 25, 3, 0, 0));
    expect(lastNightlyRun(new Date(2026, 11, 26, 3, 0, 0))).toEqual(new Date(2026, 11, 26, 3, 0, 0));
    expect(nextNightlyRun(new Date(2026, 11, 26, 10, 0, 0))).toEqual(new Date(2026, 11, 27, 3, 0, 0));
    expect(nextNightlyRun(new Date(2026, 11, 26, 2, 0, 0))).toEqual(new Date(2026, 11, 26, 3, 0, 0));
    expect(nextNightlyRun(new Date(2026, 11, 26, 3, 0, 0))).toEqual(new Date(2026, 11, 27, 3, 0, 0));
    expect(nextNightlyRun(new Date(2026, 11, 31, 12, 0, 0))).toEqual(new Date(2027, 0, 1, 3, 0, 0));
  });
});

describe("backup settings", () => {
  it("default to nightly, kept 14 days", () => {
    expect(DEFAULT_BACKUP_SETTINGS).toEqual({ nightly: true, retention_days: 14 });
    expect(backupSettings(undefined)).toEqual(DEFAULT_BACKUP_SETTINGS);
    expect(backupSettings({ retention_days: 30 })).toEqual({ nightly: true, retention_days: 30 });
    expect(backupSettings({ nightly: false }, { nightly: true, retention_days: 7 }))
      .toEqual({ nightly: false, retention_days: 7 });
  });

  it("refuse values that make no sense, in plain words", () => {
    for (const value of [0, -1, 1.5, 366, "14", null]) {
      expect(() => backupSettings({ retention_days: value }), String(value)).toThrow(/whole number of days from 1 to 365/);
    }
    expect(() => backupSettings({ nightly: "yes" })).toThrow(/on or off/);
    expect(() => backupSettings("14")).toThrow(/Backup settings/);
  });
});

describe("backup status", () => {
  const settings = DEFAULT_BACKUP_SETTINGS;
  const now = new Date(2026, 11, 26, 10, 0, 0);
  const backup = (at: Date, overrides: Partial<BackupRecord> = {}): BackupRecord => ({
    name: `reference-backup-${at.getTime()}.db`,
    created_at: at.toISOString(),
    size_bytes: 4_096,
    verified: true,
    before_restore: false,
    ...overrides
  });

  it("reads as a status line when last night's backup exists", () => {
    const last = backup(new Date(2026, 11, 26, 3, 0, 0));
    expect(describeBackups({ backups: [last], settings, now, nextRunAt: new Date(2026, 11, 27, 3, 0, 0) })).toEqual({
      supported: true,
      state: "ok",
      headline: "Nightly backup on · kept 14 days",
      detail: "Last: today at 03:00",
      nightly: true,
      retention_days: 14,
      last_success: last,
      next_run_at: new Date(2026, 11, 27, 3, 0, 0).toISOString()
    });
  });

  it("words older backups by day", () => {
    const detail = (at: Date): string => describeBackups({ backups: [backup(at)], settings, now }).detail;
    expect(detail(new Date(2026, 11, 25, 3, 0, 0))).toBe("Last: yesterday at 03:00");
    expect(detail(new Date(2026, 11, 24, 15, 5, 0))).toBe("Last: Dec 24 at 15:05");
    expect(describeBackups({ backups: [backup(new Date(2026, 11, 26, 3, 0, 0))], settings: { nightly: true, retention_days: 1 }, now }).headline)
      .toBe("Nightly backup on · kept 1 day");
  });

  it("needs a look after three days without a backup", () => {
    const fine = describeBackups({ backups: [backup(new Date(2026, 11, 23, 10, 0, 1))], settings, now });
    expect(fine.state).toBe("ok");
    const late = describeBackups({ backups: [backup(new Date(2026, 11, 23, 3, 0, 0))], settings, now });
    expect(late).toMatchObject({
      state: "needs_attention",
      detail: "No backup for 3 days. Last: Dec 23 at 03:00"
    });
    const lastYear = describeBackups({ backups: [backup(new Date(2025, 11, 23, 3, 0, 0))], settings, now });
    expect(lastYear.detail).toBe("No backup for 368 days. Last: Dec 23, 2025 at 03:00");
  });

  it("needs a look when the latest try failed, and says why", () => {
    const failed = { at: new Date(2026, 11, 26, 3, 0, 0).toISOString(), reason: "The disk is full, so the backup could not be saved." };
    const good = backup(new Date(2026, 11, 25, 3, 0, 0));
    expect(describeBackups({ backups: [good], settings, now, lastFailure: failed })).toMatchObject({
      state: "needs_attention",
      detail: "Last try failed today at 03:00: The disk is full, so the backup could not be saved. Last good backup: yesterday at 03:00",
      last_success: good,
      last_failure: failed
    });
    expect(describeBackups({ backups: [], settings, now, lastFailure: failed })).toMatchObject({
      state: "needs_attention",
      detail: "Last try failed today at 03:00: The disk is full, so the backup could not be saved. There is no backup yet"
    });
    const recovered = backup(new Date(2026, 11, 26, 9, 0, 0));
    expect(describeBackups({ backups: [recovered], settings, now, lastFailure: failed })).toMatchObject({
      state: "ok",
      detail: "Last: today at 09:00",
      last_failure: failed
    });
  });

  it("does not count a damaged file or a pre-restore copy as last night's backup", () => {
    const status = describeBackups({
      backups: [
        backup(new Date(2026, 11, 26, 9, 0, 0), { before_restore: true }),
        backup(new Date(2026, 11, 26, 3, 0, 0), { verified: false }),
        backup(new Date(2026, 11, 25, 3, 0, 0))
      ],
      settings,
      now
    });
    expect(status.detail).toBe("Last: yesterday at 03:00");
  });

  it("says when the first backup is due, and when nightly backups are off", () => {
    expect(describeBackups({ backups: [], settings, now, nextRunAt: new Date(2026, 11, 26, 10, 1, 0) })).toMatchObject({
      state: "waiting",
      detail: "First backup: today at 10:01"
    });
    expect(describeBackups({ backups: [], settings, now })).toMatchObject({ state: "waiting", detail: "No backup yet" });
    const off = { nightly: false, retention_days: 14 };
    expect(describeBackups({ backups: [], settings: off, now })).toMatchObject({
      state: "off",
      headline: "Nightly backup off",
      detail: "No backup yet"
    });
    expect(describeBackups({ backups: [backup(new Date(2026, 11, 1, 3, 0, 0))], settings: off, now })).toMatchObject({
      state: "off",
      detail: "Last: Dec 1 at 03:00"
    });
  });
});

describe("backup service", () => {
  it("backs up now, lists the backup, and reports it", async () => {
    const backups = service();
    const record = await backups.backupNow();
    expect(record).toMatchObject({ created_at: clock.toISOString(), verified: true });
    expect(backups.list()).toEqual([record]);
    expect(backups.status()).toMatchObject({
      supported: true,
      state: "ok",
      detail: "Last: today at 10:00",
      folder: layout.folder,
      last_success: record
    });
  });

  it("opens a backup as a stream for download, by exact name only", async () => {
    const backups = service();
    const record = await backups.backupNow();
    const opened = backups.open(record.name);
    const chunks: Buffer[] = [];
    for await (const chunk of opened.stream) chunks.push(chunk as Buffer);
    expect(opened.record).toEqual(record);
    expect(Buffer.concat(chunks).equals(readFileSync(join(layout.folder, record.name)))).toBe(true);

    writeFileSync(join(directory, "secret.db"), "not yours");
    for (const name of ["../secret.db", "../reference.db", `${record.name}/..`, "missing.db", ""]) {
      expect(() => backups.open(name), name).toThrow(/no backup with that name/i);
    }
  });

  it("runs one backup at a time", async () => {
    const backups = service();
    const [first, second] = await Promise.all([backups.backupNow(), backups.backupNow()]);
    expect(second).toEqual(first);
    expect(backups.list()).toHaveLength(1);
  });

  it("removes backups past the retention after a new one succeeds", async () => {
    const old = await createBackup(layout, { now: new Date(2026, 11, 1, 3, 0, 0) });
    const backups = service({ settings: { retention_days: 7 } });
    expect(backups.list()).toEqual([old]);
    const record = await backups.backupNow();
    expect(backups.list()).toEqual([record]);
  });

  it("records a failure with a plain reason, keeps old backups, and recovers", async () => {
    const good = await createBackup(layout, { now: new Date(2026, 11, 1, 3, 0, 0) });
    let damage = true;
    const backups = service({
      settings: { retention_days: 7 },
      copy: async (source, destination) => {
        await copySqliteDatabase(source, destination);
        if (damage) truncateSync(destination, 1_000);
      }
    });
    await expect(backups.backupNow()).rejects.toBeInstanceOf(BackupError);
    expect(backups.list()).toEqual([good]);
    expect(backups.status()).toMatchObject({
      state: "needs_attention",
      last_failure: { at: clock.toISOString(), reason: "The copy did not pass its check, so it was thrown away." }
    });
    expect(statSync(join(layout.folder, "last-failure.json")).mode & 0o777).toBe(0o600);

    const restarted = service();
    expect(restarted.status().last_failure?.reason).toBe("The copy did not pass its check, so it was thrown away.");

    damage = false;
    clock = new Date(clock.getTime() + MINUTE_MS);
    await backups.backupNow();
    expect(backups.status()).toMatchObject({ state: "ok", detail: "Last: today at 10:01" });
  });

  it("still reports a failure it could not write down, and ignores an unreadable record", async () => {
    rmSync(databasePath);
    const backups = service();
    writeFileSync(join(directory, "backups"), "a file where the folder should be");
    await expect(backups.backupNow()).rejects.toThrow(BackupError);
    expect(backups.status()).toMatchObject({ state: "needs_attention", last_failure: { at: clock.toISOString() } });

    rmSync(join(directory, "backups"));
    const fresh = service();
    await expect(fresh.backupNow()).rejects.toThrow(/database file is missing/);
    expect(existsSync(layout.folder)).toBe(false);
    mkdirSync(layout.folder);
    writeFileSync(join(layout.folder, "last-failure.json"), "{ not json");
    expect(service().status().last_failure).toBeUndefined();
    writeFileSync(join(layout.folder, "last-failure.json"), JSON.stringify({ at: "soon", reason: 5 }));
    expect(service().status().last_failure).toBeUndefined();
  });

  it("changes settings while running, and refuses bad ones", () => {
    const backups = service();
    expect(backups.settings()).toEqual(DEFAULT_BACKUP_SETTINGS);
    expect(backups.updateSettings({ retention_days: 30 })).toEqual({ nightly: true, retention_days: 30 });
    expect(backups.status().headline).toBe("Nightly backup on · kept 30 days");
    expect(() => backups.updateSettings({ retention_days: 0 })).toThrow(/whole number of days/);
    expect(backups.settings().retention_days).toBe(30);
  });
});

describe("nightly schedule", () => {
  it("does nothing until started, and nothing after it is stopped", async () => {
    const backups = service();
    expect(liveTimers()).toEqual([]);
    backups.start();
    backups.start();
    expect(liveTimers()).toHaveLength(1);
    await backups.stop();
    expect(liveTimers()).toEqual([]);
  });

  it("catches up shortly after start when last night's backup was missed", async () => {
    await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const backups = service();
    backups.start();
    expect(backups.status().next_run_at).toBe(new Date(clock.getTime() + MINUTE_MS).toISOString());

    const ranAt = await fireNextTimer(backups);
    expect(ranAt).toEqual(new Date(2026, 11, 26, 10, 1, 0));
    expect(backups.list()[0]).toMatchObject({ created_at: ranAt.toISOString(), verified: true });
    expect(liveTimers()).toEqual([new Date(2026, 11, 27, 3, 0, 0).getTime()]);
  });

  it("makes the first backup shortly after the first start", async () => {
    const backups = service();
    backups.start();
    await fireNextTimer(backups);
    expect(backups.list()).toHaveLength(1);
  });

  it("waits for 03:00 when last night's backup exists, then runs every night", async () => {
    await createBackup(layout, { now: new Date(2026, 11, 26, 3, 0, 0) });
    const backups = service();
    backups.start();
    expect(liveTimers()).toEqual([new Date(2026, 11, 27, 3, 0, 0).getTime()]);

    expect(await fireNextTimer(backups)).toEqual(new Date(2026, 11, 27, 3, 0, 0));
    expect(await fireNextTimer(backups)).toEqual(new Date(2026, 11, 28, 3, 0, 0));
    expect(backups.list().map((backup) => backup.created_at)).toEqual([
      new Date(2026, 11, 28, 3, 0, 0).toISOString(),
      new Date(2026, 11, 27, 3, 0, 0).toISOString(),
      new Date(2026, 11, 26, 3, 0, 0).toISOString()
    ]);
  });

  it("does not catch up when a backup was made by hand since 03:00", async () => {
    await createBackup(layout, { now: new Date(2026, 11, 26, 8, 0, 0) });
    const backups = service();
    backups.start();
    expect(liveTimers()).toEqual([new Date(2026, 11, 27, 3, 0, 0).getTime()]);
  });

  it("waits out a timer that fires early instead of backing up twice", async () => {
    await createBackup(layout, { now: new Date(2026, 11, 26, 3, 0, 0) });
    const backups = service();
    backups.start();
    const [timer] = pending;
    timer!.cancelled = true;
    clock = new Date(2026, 11, 27, 2, 59, 59);
    timer!.run();
    await backups.idle();
    expect(backups.list()).toHaveLength(1);
    expect(liveTimers()).toEqual([new Date(2026, 11, 27, 3, 0, 0).getTime()]);
  });

  it("keeps the schedule going after a failed night", async () => {
    await createBackup(layout, { now: new Date(2026, 11, 26, 3, 0, 0) });
    let fail = true;
    const backups = service({
      copy: async (source, destination) => {
        if (fail) throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
        await copySqliteDatabase(source, destination);
      }
    });
    backups.start();
    await fireNextTimer(backups);
    expect(backups.status()).toMatchObject({
      state: "needs_attention",
      next_run_at: new Date(2026, 11, 28, 3, 0, 0).toISOString()
    });
    fail = false;
    await fireNextTimer(backups);
    expect(backups.status().state).toBe("ok");
  });

  it("forgets the schedule when stopped during a nightly backup", async () => {
    await createBackup(layout, { now: new Date(2026, 11, 26, 3, 0, 0) });
    const backups = service();
    backups.start();
    const [timer] = pending;
    timer!.cancelled = true;
    clock = new Date(2026, 11, 27, 3, 0, 0);
    timer!.run();
    await backups.stop();
    expect(backups.list()).toHaveLength(2);
    expect(liveTimers()).toEqual([]);
    expect(backups.status().next_run_at).toBeUndefined();
  });

  it("stops and restarts the schedule when nightly backups are switched off and on", async () => {
    await createBackup(layout, { now: new Date(2026, 11, 26, 3, 0, 0) });
    const backups = service();
    backups.start();
    backups.updateSettings({ nightly: false });
    expect(liveTimers()).toEqual([]);
    expect(backups.status()).toMatchObject({ state: "off", headline: "Nightly backup off" });
    expect(backups.status().next_run_at).toBeUndefined();
    backups.updateSettings({ nightly: true });
    expect(liveTimers()).toEqual([new Date(2026, 11, 27, 3, 0, 0).getTime()]);

    const idle = service({ settings: { nightly: false } });
    idle.start();
    expect(liveTimers()).toHaveLength(1);
  });

  it("uses real timers that never keep the server alive", async () => {
    await createBackup(layout, { now: new Date() });
    const backups = createBackupService({ storage: { driver: "sqlite", location: databasePath, persistent: true } });
    services.push(backups);
    backups.start();
    expect(Date.parse(backups.status().next_run_at!)).toBeGreaterThan(Date.now());
    await backups.stop();
    expect(backups.status().next_run_at).toBeUndefined();
  });
});

describe("where OpenRegulars does not make backups", () => {
  it("points a Postgres install at the database's own backups", async () => {
    const backups = service({ storage: { driver: "postgres", location: "postgres://db.example.test/lip", persistent: true } });
    expect(backups.status()).toEqual({
      supported: false,
      state: "external",
      headline: "Backups are handled by your database",
      detail: "OpenRegulars does not back up a Postgres database itself. Use your database provider's backups, and test a restore.",
      docs: "docs/postgres.md",
      nightly: false,
      retention_days: 14
    });
    backups.start();
    expect(liveTimers()).toEqual([]);
    expect(backups.list()).toEqual([]);
    await expect(backups.backupNow()).rejects.toThrow(/database provider's backups/);
    expect(() => backups.open("anything.db")).toThrow(/no backup with that name/i);
    expect(existsSync(join(directory, "backups"))).toBe(false);
  });

  it("says an in-memory server has nothing to back up", async () => {
    const backups = service({ storage: { driver: "sqlite", location: ":memory:", persistent: false } });
    expect(backups.status()).toMatchObject({
      supported: false,
      state: "unavailable",
      headline: "Nothing to back up",
      detail: "This server keeps its data in memory only, so it is gone when the server stops."
    });
    await expect(backups.backupNow()).rejects.toThrow(/in memory only/);
    expect(readdirSync(directory)).toEqual(["reference.db"]);
  });
});
