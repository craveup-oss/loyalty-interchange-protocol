import { existsSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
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

function read(): string | null {
  const store = new SqliteStateStore<string>({ path: database, key: "seed" });
  try {
    return store.load();
  } finally {
    store.close();
  }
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
    await expect(runBackupRestore("any.db", {}, output, environment)).rejects.toThrow(/Postgres/);
    expect(readdirSync(directory)).toEqual(["reference.db"]);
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

describe("lip backup restore", () => {
  it("warns what will be lost, restores, and says where the previous database is kept", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    write("earned after the backup");

    const result = await runBackupRestore(join(layout.folder, backup.name), { database }, output, {});

    expect(read()).toBe("at backup time");
    expect(result.previous.kept).toBe("backup");
    const warning = lines.findIndex((line) => /Anything earned or redeemed after this backup was made will be gone/.test(line));
    const done = lines.findIndex((line) => line.startsWith("Restored."));
    expect(warning).toBeGreaterThanOrEqual(0);
    expect(done).toBeGreaterThan(warning);
    expect(lines[done]).toBe("Restored. The database now holds what it held on 2026-12-25 03:00.");
    expect(printed()).toContain(`The database as it was just before is kept at ${(result.previous as { path: string }).path}`);
    expect(printed()).toMatch(/Guests erased after this backup was made are back.*Erase them again/s);
  });

  it("refuses while the server is running", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const platform = await createDemoPlatform({ databasePath: database, seed: false });
    try {
      await expect(runBackupRestore(join(layout.folder, backup.name), { database }, output, {}))
        .rejects.toThrow(/Stop the server, then restore/);
    } finally {
      await platform.close();
    }
    expect(printed()).not.toMatch(/Restored/);
  });

  it("explains an unreadable previous database and a first-time restore", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const fresh = join(directory, "fresh.db");
    await runBackupRestore(join(layout.folder, backup.name), { database: fresh }, output, {});
    expect(printed()).toContain("There was no database here before.");
    expect(printed()).toContain("Restored. The database now holds what it held when that backup was made.");

    lines = [];
    writeFileSync(database, "overwritten with something that is not a database at all");
    const result = await runBackupRestore(join(layout.folder, backup.name), { database }, output, {});
    expect(printed()).toContain(
      `The previous database could not be copied safely, so it was moved to ${(result.previous as { path: string }).path}`
    );
    expect(printed()).toMatch(/Delete it once you are sure you no longer need it/);
  });
});
