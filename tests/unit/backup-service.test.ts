import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteStateStore, copySqliteDatabase } from "@loyalty-interchange/storage-sqlite";
import { BackupError, DEFAULT_BACKUP_SETTINGS, createBackup } from "@loyalty-interchange/server";
import { MINUTE_MS, useBackupHarness } from "./backup-harness.js";

const h = useBackupHarness();

describe("backup service", () => {
  it("backs up now, lists the backup, and reports it", async () => {
    const backups = h.service();
    const record = await backups.backupNow();
    expect(record).toMatchObject({ created_at: h.clock.toISOString(), complete: true });
    expect(backups.list()).toEqual([record]);
    expect(backups.status()).toMatchObject({
      supported: true,
      state: "ok",
      detail: "Last: today at 10:00",
      folder: h.layout.folder,
      last_success: record
    });
  });

  it("opens a backup as a stream for download, by exact name only", async () => {
    const backups = h.service();
    const record = await backups.backupNow();
    const opened = backups.open(record.name);
    const chunks: Buffer[] = [];
    for await (const chunk of opened.stream) chunks.push(chunk as Buffer);
    expect(opened.record).toEqual(record);
    expect(Buffer.concat(chunks).equals(readFileSync(join(h.layout.folder, record.name)))).toBe(true);

    writeFileSync(join(h.directory, "secret.db"), "not yours");
    for (const name of ["../secret.db", "../reference.db", `${record.name}/..`, "missing.db", ""]) {
      expect(() => backups.open(name), name).toThrow(/no backup with that name/i);
    }
  });

  it("runs one backup at a time", async () => {
    const backups = h.service();
    const [first, second] = await Promise.all([backups.backupNow(), backups.backupNow()]);
    expect(second).toEqual(first);
    expect(backups.list()).toHaveLength(1);
  });

  it("removes backups past the retention after a new one succeeds", async () => {
    const old = await createBackup(h.layout, { now: new Date(2026, 11, 1, 3, 0, 0) });
    const backups = h.service({ settings: { retention_days: 7 } });
    expect(backups.list()).toEqual([old]);
    const record = await backups.backupNow();
    expect(backups.list()).toEqual([record]);
  });

  it("records a failure with a plain reason, keeps old backups, and recovers", async () => {
    const good = await createBackup(h.layout, { now: new Date(2026, 11, 1, 3, 0, 0) });
    let damage = true;
    const backups = h.service({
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
      last_failure: { at: h.clock.toISOString(), reason: "The copy did not pass its check, so it was thrown away." }
    });
    expect(statSync(join(h.layout.folder, "reference.db-last-failure.json")).mode & 0o777).toBe(0o600);

    const restarted = h.service();
    expect(restarted.status().last_failure?.reason).toBe("The copy did not pass its check, so it was thrown away.");

    damage = false;
    h.clock = new Date(h.clock.getTime() + MINUTE_MS);
    await backups.backupNow();
    expect(backups.status()).toMatchObject({ state: "ok", detail: "Last: today at 10:01" });
  });

  it("still reports a failure it could not write down, and ignores an unreadable record", async () => {
    rmSync(h.databasePath);
    const backups = h.service();
    writeFileSync(join(h.directory, "backups"), "a file where the folder should be");
    await expect(backups.backupNow()).rejects.toThrow(BackupError);
    expect(backups.status()).toMatchObject({ state: "needs_attention", last_failure: { at: h.clock.toISOString() } });

    rmSync(join(h.directory, "backups"));
    const fresh = h.service();
    await expect(fresh.backupNow()).rejects.toThrow(/database file is missing/);
    expect(existsSync(h.layout.folder)).toBe(false);
    mkdirSync(h.layout.folder);
    writeFileSync(join(h.layout.folder, "reference.db-last-failure.json"), "{ not json");
    expect(h.service().status().last_failure).toBeUndefined();
    writeFileSync(join(h.layout.folder, "reference.db-last-failure.json"), JSON.stringify({ at: "soon", reason: 5 }));
    expect(h.service().status().last_failure).toBeUndefined();
  });

  it("keeps each database's failure to itself when two share a folder", async () => {
    const sibling = join(h.directory, "second.db");
    const store = new SqliteStateStore<string>({ path: sibling, key: "seed" });
    store.save("second");
    store.close();
    const failing = h.service({ copy: async () => { throw new Error("boom"); } });
    await expect(failing.backupNow()).rejects.toThrow(BackupError);
    const other = h.service({ storage: { driver: "sqlite", location: sibling, persistent: true } });
    await other.backupNow();
    expect(other.status()).toMatchObject({ state: "ok" });
    expect(other.status().last_failure).toBeUndefined();
    expect(failing.status().last_failure).toBeDefined();
  });

  it("does not trust a backup that was damaged without changing its length", async () => {
    const good = await createBackup(h.layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const damaged = await createBackup(h.layout, { now: new Date(2026, 11, 26, 3, 0, 0) });
    const path = join(h.layout.folder, damaged.name);
    const bytes = readFileSync(path);
    bytes.fill(0x41, 200, bytes.length);
    writeFileSync(path, bytes);

    const backups = h.service();
    expect(backups.list()[0]).toMatchObject({ name: damaged.name, complete: true });
    expect(backups.status()).toMatchObject({ detail: "Last: yesterday at 03:00", last_success: good });
  });

  it("reports a good backup as good when older backups cannot be cleared out", async () => {
    await createBackup(h.layout, { now: new Date(2026, 11, 1, 3, 0, 0) });
    const stuck = join(h.layout.folder, ".0b6f3c1e.partial");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "inside"), "x");
    const long = new Date(2026, 11, 1);
    utimesSync(stuck, long, long);

    const backups = h.service({ settings: { retention_days: 7 } });
    const record = await backups.backupNow();
    expect(record.complete).toBe(true);
    expect(backups.status()).toMatchObject({
      state: "ok",
      last_success: record,
      cleanup_warning: { at: h.clock.toISOString(), reason: "The backup was made, but older backups could not be removed." }
    });
    expect(backups.status().last_failure).toBeUndefined();

    rmSync(stuck, { recursive: true });
    h.clock = new Date(h.clock.getTime() + MINUTE_MS);
    await backups.backupNow();
    expect(backups.status().cleanup_warning).toBeUndefined();
  });

  it("changes settings while running, and refuses bad ones", () => {
    const backups = h.service();
    expect(backups.settings()).toEqual(DEFAULT_BACKUP_SETTINGS);
    expect(backups.updateSettings({ retention_days: 30 })).toEqual({ nightly: true, retention_days: 30 });
    expect(backups.status().headline).toBe("Nightly backup on · kept 30 days");
    expect(() => backups.updateSettings({ retention_days: 0 })).toThrow(/whole number of days/);
    expect(backups.settings().retention_days).toBe(30);
  });
});


describe("where OpenRegulars does not make backups", () => {
  it("points a Postgres install at the database's own backups", async () => {
    const backups = h.service({ storage: { driver: "postgres", location: "postgres://db.example.test/lip", persistent: true } });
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
    expect(h.liveTimers()).toEqual([]);
    expect(backups.list()).toEqual([]);
    await expect(backups.backupNow()).rejects.toThrow(/database provider's backups/);
    expect(() => backups.open("anything.db")).toThrow(/no backup with that name/i);
    expect(existsSync(join(h.directory, "backups"))).toBe(false);
  });

  it("says an in-memory server has nothing to back up", async () => {
    const backups = h.service({ storage: { driver: "sqlite", location: ":memory:", persistent: false } });
    expect(backups.status()).toMatchObject({
      supported: false,
      state: "unavailable",
      headline: "Nothing to back up",
      detail: "This server keeps its data in memory only, so it is gone when the server stops."
    });
    await expect(backups.backupNow()).rejects.toThrow(/in memory only/);
    expect(readdirSync(h.directory)).toEqual(["reference.db"]);
  });
});
