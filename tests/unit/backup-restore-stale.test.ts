import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStateStore, verifySqliteStateDatabase } from "@loyalty-interchange/storage-sqlite";
import {
  backupLayout,
  createBackup,
  describeRestore,
  restoreBackup,
  type BackupLayout
} from "@loyalty-interchange/server";

const now = new Date(2026, 11, 26, 10, 0, 0);
const ASIDE = /^reference\.db\.replaced-2026-12-26-100000[+-]\d{4}/;
let directory: string;
let databasePath: string;
let layout: BackupLayout;
let backupPath: string;

function write(value: string, key = "seed"): void {
  const store = new SqliteStateStore<string>({ path: databasePath, key });
  store.save(value);
  store.close();
}

function read(key = "seed", path = databasePath): string | null {
  const store = new SqliteStateStore<string>({ path, key });
  try {
    return store.load();
  } finally {
    store.close();
  }
}

const beside = (): string[] => readdirSync(directory).filter((name) => name !== "backups").sort();
const sideFiles = (): string[] => beside().filter((name) => /^reference\.db-(wal|shm|journal)$/.test(name));

/**
 * Leaves the log of a killed server beside the database: writes made after the
 * backup that never reached the main file. Returns the log's bytes.
 */
function leaveStaleLog(shape: "small" | "larger", main: "kept" | "missing" | "empty"): Buffer {
  const writer = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
  writer.save(shape === "larger" ? `stale ${"s".repeat(300_000)}` : "stale");
  if (shape === "larger") write("stale extra row", "extra");
  const log = readFileSync(`${databasePath}-wal`);
  copyFileSync(`${databasePath}-wal`, join(directory, "wal.saved"));
  copyFileSync(`${databasePath}-shm`, join(directory, "shm.saved"));
  copyFileSync(databasePath, join(directory, "main.saved"));
  writer.close();
  copyFileSync(join(directory, "main.saved"), databasePath);
  if (main === "missing") rmSync(databasePath);
  if (main === "empty") truncateSync(databasePath, 0);
  copyFileSync(join(directory, "wal.saved"), `${databasePath}-wal`);
  copyFileSync(join(directory, "shm.saved"), `${databasePath}-shm`);
  for (const saved of ["wal.saved", "shm.saved", "main.saved"]) rmSync(join(directory, saved));
  return log;
}

/** A real unfinished change: a writer killed in the middle of a transaction, leaving `<path>-journal`. */
function leaveHotJournal(path: string): void {
  const script = `
    const Database = require("better-sqlite3");
    const database = new Database(process.argv[1]);
    database.pragma("journal_mode = DELETE");
    database.pragma("cache_size = 5");
    database.exec("CREATE TABLE IF NOT EXISTS pad (x)");
    database.exec("BEGIN; UPDATE lip_state SET value = '\\"never committed\\"'");
    const insert = database.prepare("INSERT INTO pad VALUES (?)");
    for (let index = 0; index < 400; index += 1) insert.run("p".repeat(2000));
    process.kill(process.pid, "SIGKILL");
  `;
  spawnSync(process.execPath, ["-e", script, path]);
  expect(existsSync(`${path}-journal`)).toBe(true);
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "lip-restore-stale-"));
  databasePath = join(directory, "reference.db");
  write("in the backup");
  layout = backupLayout(databasePath);
  backupPath = join(layout.folder, (await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) })).name);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("after a restore the database is exactly what the backup held", () => {
  const cases = (["missing", "empty"] as const).flatMap((main) =>
    (["small", "larger"] as const).map((shape) => ({ main, shape })));

  it.each(cases)("when the main file is $main and a $shape log of later writes was left", async ({ main, shape }) => {
    const log = leaveStaleLog(shape, main);
    chmodSync(`${databasePath}-wal`, 0o640);

    const result = await restoreBackup({ databasePath, backupPath, now, allowNewDatabase: true });

    expect(sideFiles()).toEqual([]);
    expect(verifySqliteStateDatabase(databasePath)).toEqual({ stateKeys: 1 });
    expect(read()).toBe("in the backup");
    expect(read("extra")).toBeNull();
    const kept = beside().filter((name) => ASIDE.test(name));
    expect(kept.map((name) => name.replace(ASIDE, ""))).toEqual(["-shm", "-wal"]);
    expect(readFileSync(join(directory, kept[1]!)).equals(log)).toBe(true);
    expect(statSync(join(directory, kept[1]!)).mode & 0o777).toBe(0o640);
    expect(result.previous).toEqual({ kept: "none" });
    expect(result.stale_files).toEqual(kept.map((name) => `${layout.databasePath.replace(/reference\.db$/, "")}${name}`));
  });

  it("when the database is there with its own log: the log is kept in the copy made first", async () => {
    leaveStaleLog("small", "kept");

    const result = await restoreBackup({ databasePath, backupPath, now });

    expect(sideFiles()).toEqual([]);
    expect(read()).toBe("in the backup");
    expect(result.stale_files).toEqual([]);
    const before = join(directory, "before.db");
    copyFileSync((result.previous as { path: string }).path, before);
    expect(read("seed", before)).toBe("stale");
  });

  it("when an unfinished change was left with no main file", async () => {
    const other = join(directory, "other.db");
    copyFileSync(backupPath, other);
    leaveHotJournal(other);
    const journal = readFileSync(`${other}-journal`);
    rmSync(databasePath);
    copyFileSync(`${other}-journal`, `${databasePath}-journal`);

    const result = await restoreBackup({ databasePath, backupPath, now, allowNewDatabase: true });

    expect(sideFiles()).toEqual([]);
    expect(read()).toBe("in the backup");
    const kept = result.stale_files.find((path) => /\.replaced-.*-journal$/.test(path));
    expect(readFileSync(kept!).equals(journal)).toBe(true);
  });

  it("when the database itself has an unfinished change: it is kept whole under a second name", async () => {
    write("current");
    leaveHotJournal(databasePath);

    const result = await restoreBackup({ databasePath, backupPath, now });

    expect(sideFiles()).toEqual([]);
    expect(read()).toBe("in the backup");
    expect(result.previous.kept).toBe("set_aside");
    expect(existsSync(`${(result.previous as { path: string }).path}-journal`)).toBe(true);
  });
});

describe("a file beside the backup that is not its own", () => {
  it("is never read into the restore: a log beside a finished backup is refused, by name", async () => {
    write("written after the backup");
    const writer = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
    writer.save("later still, only in a log");
    copyFileSync(`${databasePath}-wal`, `${backupPath}-wal`);
    writer.close();

    expect(() => describeRestore({ databasePath, backupPath })).toThrow(`${backupPath}-wal`);
    await expect(restoreBackup({ databasePath, backupPath, now })).rejects.toThrow(/Nothing was changed/);
    expect(read()).toBe("later still, only in a log");
    expect(readdirSync(layout.folder).filter((name) => name.includes("before-restore"))).toEqual([]);
  });

  it("is refused when it is an unfinished change, with that reason", async () => {
    const copy = join(directory, "copied-elsewhere.db");
    copyFileSync(backupPath, copy);
    leaveHotJournal(copy);
    write("current");

    await expect(restoreBackup({ databasePath, backupPath: copy, now }))
      .rejects.toThrow(/copied-elsewhere\.db-journal beside it.*Nothing was changed/s);
    expect(read()).toBe("current");
  });
});
