import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import {
  BackupError,
  backupLayout,
  createBackup,
  listBackups,
  restoreBackup,
  type BackupLayout
} from "@loyalty-interchange/server";

let directory: string;
let databasePath: string;
let layout: BackupLayout;

function write(value: string, path = databasePath): void {
  const store = new SqliteStateStore<string>({ path, key: "seed" });
  store.save(value);
  store.close();
}

function read(path = databasePath): string | null {
  const store = new SqliteStateStore<string>({ path, key: "seed" });
  try {
    return store.load();
  } finally {
    store.close();
  }
}

/** Leaves `target` as a crash would: an older main file with the newest write only in its log. */
function crashWith(newest: string, target: string, source = databasePath): void {
  const writer = new SqliteStateStore<string>({ path: source, key: "seed" });
  writer.save(newest);
  copyFileSync(source, target);
  copyFileSync(`${source}-wal`, `${target}-wal`);
  writer.close();
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "lip-backup-restore-safety-"));
  databasePath = join(directory, "reference.db");
  write("older");
  layout = backupLayout(databasePath);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("restoring a file that has a write-ahead log beside it", () => {
  it("restores the newest committed writes, not only what the main file holds", async () => {
    const old = join(directory, "old");
    mkdirSync(old);
    crashWith("newest, still in the log", join(old, "reference.db"));
    write("current");

    await restoreBackup({ databasePath, backupPath: join(old, "reference.db") });

    expect(read()).toBe("newest, still in the log");
    expect(readdirSync(old).sort()).toEqual(["reference.db", "reference.db-shm", "reference.db-wal"]);
  });

  it("restores a database that an earlier restore set aside, log included", async () => {
    const good = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const aside = `${databasePath}.replaced-2026-12-26-100000-0800`;
    crashWith("set aside with its log", aside);

    await restoreBackup({ databasePath, backupPath: aside });

    expect(read()).toBe("set aside with its log");
    expect(listBackups(layout).map((backup) => backup.name)).toContain(good.name);
  });

  it("leaves nothing new beside a plain copy that had no log", async () => {
    const raw = join(directory, "copies");
    mkdirSync(raw);
    copyFileSync(databasePath, join(raw, "plain.db"));
    write("current");
    await restoreBackup({ databasePath, backupPath: join(raw, "plain.db") });
    expect(read()).toBe("older");
    expect(readdirSync(raw)).toEqual(["plain.db"]);
  });
});

describe("restore refuses", () => {
  it("the live database under another name", async () => {
    const alias = join(directory, "alias.db");
    linkSync(databasePath, alias);
    await expect(restoreBackup({ databasePath, backupPath: alias })).rejects.toThrow(/is the database itself/);
    expect(read()).toBe("older");
  });

  it("a path with no database, and creates nothing there", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const mistyped = join(directory, "typo", "reference.db");
    await expect(restoreBackup({ databasePath: mistyped, backupPath: join(layout.folder, backup.name) }))
      .rejects.toThrow(/There is no database at .*typo.*--new-database/s);
    expect(existsSync(join(directory, "typo"))).toBe(false);

    const sameFolder = join(directory, "absent.db");
    await expect(restoreBackup({ databasePath: sameFolder, backupPath: join(layout.folder, backup.name) }))
      .rejects.toThrow(/There is no database at/);
    expect(readdirSync(directory).filter((name) => name.startsWith("absent"))).toEqual([]);
  });

  it("while another program has the database open, and changes nothing", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const other = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
    other.save("current");
    try {
      await expect(restoreBackup({ databasePath, backupPath: join(layout.folder, backup.name) }))
        .rejects.toThrow(/Another program has the database open/);
      expect(other.load()).toBe("current");
    } finally {
      other.close();
    }
    expect(read()).toBe("current");
    expect(readdirSync(directory).filter((name) => name.includes(".restore-"))).toEqual([]);
  });

  it("with a plain reason when it may not open the database's lock", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    mkdirSync(`${databasePath}.lock`);
    const error = await restoreBackup({ databasePath, backupPath: join(layout.folder, backup.name) })
      .then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(BackupError);
    expect((error as BackupError).message).toMatch(/not allowed to write/);
    expect((error as BackupError).detail).toBeTruthy();
  });

  it("a database file with nothing in it", async () => {
    const empty = join(directory, "empty-backup.db");
    new SqliteStateStore<string>({ path: empty, key: "unused" }).close();
    await expect(restoreBackup({ databasePath, backupPath: empty })).rejects.toThrow(/Nothing was changed/);
    expect(read()).toBe("older");
  });
});

describe("what an interrupted restore left behind", () => {
  it("is cleared away by the next restore", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const leftover = join(directory, ".reference.db.restore-3f2b8c1e-0000-4000-8000-000000000000.partial");
    for (const path of [leftover, `${leftover}-journal`]) writeFileSync(path, "guest details from a killed restore");
    writeFileSync(join(directory, ".other.db.restore-3f2b8c1e-0000-4000-8000-000000000000.partial"), "not ours");

    await restoreBackup({ databasePath, backupPath: join(layout.folder, backup.name) });

    expect(readdirSync(directory).filter((name) => name.includes(".restore-")))
      .toEqual([".other.db.restore-3f2b8c1e-0000-4000-8000-000000000000.partial"]);
    expect(statSync(databasePath).isFile()).toBe(true);
  });
});
