import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import { backupLayout, createBackup, createDemoPlatform, listBackups, type BackupLayout } from "@loyalty-interchange/server";
import { runBackupList, runBackupNow, runBackupRestore } from "@loyalty-interchange/cli";

const DAY_MS = 86_400_000;
let directory: string;
let database: string;
let layout: BackupLayout;
let lines: string[];
const output = (line: string): void => { lines.push(line); };
const printed = (): string => lines.join("\n");

function write(value: string): void {
  const store = new SqliteStateStore<string>({ path: database, key: "seed" });
  store.save(value);
  store.close();
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "lip-backup-cli-"));
  database = join(directory, "reference.db");
  write("at backup time");
  layout = backupLayout(database);
  lines = [];
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("lip backup now", () => {
  it("makes a backup and says where it is and that it shares the database's disk", async () => {
    const record = await runBackupNow({ database }, output, {});
    expect(listBackups(layout)).toEqual([record]);
    expect(printed()).toContain(`Backup made: ${join(layout.folder, record.name)}`);
    expect(printed()).toMatch(/same disk as the database.*Copy it somewhere else/s);
  });

  it("reads the database path from LIP_DATABASE_PATH", async () => {
    const record = await runBackupNow({}, output, { LIP_DATABASE_PATH: database });
    expect(listBackups(layout)).toEqual([record]);
  });

  it("keeps older backups unless told how many days to keep", async () => {
    const old = await createBackup(layout, { now: new Date(Date.now() - 40 * DAY_MS) });
    const first = await runBackupNow({ database }, output, {});
    expect(listBackups(layout).map((backup) => backup.name)).toContain(old.name);
    expect(printed()).not.toMatch(/Removed/);

    await runBackupNow({ database, keepDays: 14 }, output, {});
    expect(listBackups(layout).map((backup) => backup.name)).not.toContain(old.name);
    expect(listBackups(layout).map((backup) => backup.name)).toContain(first.name);
    expect(printed()).toContain("Removed 1 backup older than 14 days.");
    await expect(runBackupNow({ database, keepDays: 0 }, output, {})).rejects.toThrow(/whole number of days/);
  });

  it("works while a server is running on the database", async () => {
    const platform = await createDemoPlatform({ databasePath: database, seed: false });
    try {
      const record = await runBackupNow({ database }, output, {});
      expect(record.complete).toBe(true);
    } finally {
      await platform.close();
    }
  });

  it("fails plainly on a mistyped path without creating anything", async () => {
    const mistyped = join(directory, "typo", "reference.db");
    await expect(runBackupNow({ database: mistyped }, output, {})).rejects.toThrow(/database file is missing/);
    expect(existsSync(join(directory, "typo"))).toBe(false);
  });

  it("sends a Postgres install to the database's own backups", async () => {
    const environment = { LIP_DATABASE_URL: "postgres://db.example.test/lip" };
    await expect(runBackupNow({}, output, environment)).rejects.toThrow(/Postgres.*docs\/postgres\.md/s);
    expect(() => runBackupList({}, output, environment)).toThrow(/Postgres/);
    await expect(runBackupRestore("any.db", { yes: true }, output, environment)).rejects.toThrow(/Postgres/);
    const record = await runBackupNow({ database }, output, environment);
    expect(listBackups(layout)).toEqual([record]);
  });

  it("reports the backup as made when older ones cannot be cleared out", async () => {
    await createBackup(layout, { now: new Date(Date.now() - 40 * DAY_MS) });
    const stuck = join(layout.folder, ".0b6f3c1e.partial");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "inside"), "x");
    const long = new Date(Date.now() - 3 * DAY_MS);
    utimesSync(stuck, long, long);

    const record = await runBackupNow({ database, keepDays: 14 }, output, {});
    expect(record.complete).toBe(true);
    expect(printed()).toContain(`Backup made: ${join(layout.folder, record.name)}`);
    expect(printed()).toMatch(/The backup is safe, but older backups could not be removed/);
  });

  it("gives the plain reason and the technical detail when a backup fails", async () => {
    writeFileSync(database, "overwritten with something that is not a database at all");
    await expect(runBackupNow({ database }, output, {}))
      .rejects.toThrow(/reference\.db is damaged and could not be read\.\n\s+Technical detail: file is not a database/);
  });
});

describe("lip backup list", () => {
  it("says so when there are none", () => {
    expect(runBackupList({ database }, output, {})).toEqual([]);
    expect(printed()).toBe(`No backups yet in ${layout.folder}`);
  });

  it("lists time, size and state, newest first", async () => {
    const older = await createBackup(layout, { now: new Date(2026, 11, 24, 3, 0, 0) });
    const damaged = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const kept = await createBackup(layout, { now: new Date(2026, 11, 26, 9, 30, 0), beforeRestore: true });
    truncateSync(join(layout.folder, damaged.name), 2_048);

    expect(runBackupList({ database }, output, {}).map((backup) => backup.name))
      .toEqual([kept.name, damaged.name, older.name]);
    expect(lines).toEqual([
      `Backups of ${layout.databasePath} in ${layout.folder}:`,
      `  2026-12-26 09:30  12.0 KB  ${kept.name}  (the database as it was before a restore)`,
      `  2026-12-25 03:00  2.0 KB  ${damaged.name}  (incomplete: do not rely on this one)`,
      `  2026-12-24 03:00  12.0 KB  ${older.name}`
    ]);
  });
});
