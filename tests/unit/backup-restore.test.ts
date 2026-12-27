import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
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
  createDemoPlatform,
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

/** Everything in the database's folder except the backups folder and the lock file. */
const besideDatabase = (): string[] =>
  readdirSync(directory).filter((name) => name !== "backups" && !name.endsWith(".lock")).sort();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "lip-backup-restore-"));
  databasePath = join(directory, "reference.db");
  write("at backup time");
  layout = backupLayout(databasePath);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("restoreBackup", () => {
  it("replaces the database and keeps a verified copy of what was there", async () => {
    const madeAt = new Date(2026, 11, 25, 3, 0, 0);
    const backup = await createBackup(layout, { now: madeAt });
    write("earned after the backup");
    const now = new Date(2026, 11, 26, 10, 0, 0);

    const result = await restoreBackup({ databasePath, backupPath: join(layout.folder, backup.name), now });

    expect(read()).toBe("at backup time");
    const [kept, original] = listBackups(layout);
    expect(original).toEqual(backup);
    expect(kept).toMatchObject({ created_at: now.toISOString(), complete: true, before_restore: true });
    expect(read(join(layout.folder, kept!.name))).toBe("earned after the backup");
    expect(result).toEqual({
      database: layout.databasePath,
      restored_from: join(layout.folder, backup.name),
      backup_created_at: madeAt.toISOString(),
      previous: { kept: "backup", path: join(layout.folder, kept!.name) },
      stale_files: []
    });
  });

  it("refuses while a server is running on the database, and changes nothing", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const platform = await createDemoPlatform({ databasePath, seed: false });
    try {
      await platform.customerData.upsertProfile({ member_id: "member-001", email: "guest@example.test" });
      const before = besideDatabase();
      const refused = await restoreBackup({ databasePath, backupPath: join(layout.folder, backup.name) })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(BackupError);
      expect((refused as Error).message).toMatch(/Stop the server, then restore/);
      expect(besideDatabase()).toEqual(before);
      expect(listBackups(layout)).toEqual([backup]);
      expect(platform.customerData.listProfiles()).toHaveLength(1);
    } finally {
      await platform.close();
    }
    const reopened = await createDemoPlatform({ databasePath, seed: false });
    expect(reopened.customerData.listProfiles()).toHaveLength(1);
    await reopened.close();
  });

  it("brings back guest profiles for a server started afterwards", async () => {
    const first = await createDemoPlatform({ databasePath, reset: true, seed: false });
    await first.customerData.upsertProfile({ member_id: "member-001", email: "kept@example.test" });
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    await first.customerData.upsertProfile({ member_id: "member-002", email: "later@example.test" });
    await first.close();

    await restoreBackup({ databasePath, backupPath: join(layout.folder, backup.name) });

    const second = await createDemoPlatform({ databasePath, seed: false });
    try {
      expect(second.customerData.listProfiles().map((profile) => profile.email)).toEqual(["kept@example.test"]);
      expect(second.engine.inspectAdmin().members).toHaveLength(1);
    } finally {
      await second.close();
    }
  });

  it("does not let writes left over from the old database leak into the restored one", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const crashed = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
    crashed.save("written just before a crash");
    copyFileSync(`${databasePath}-wal`, join(directory, "saved-wal"));
    crashed.close();
    copyFileSync(join(directory, "saved-wal"), `${databasePath}-wal`);
    rmSync(join(directory, "saved-wal"));

    await restoreBackup({ databasePath, backupPath: join(layout.folder, backup.name) });

    expect(besideDatabase()).toEqual(["reference.db"]);
    expect(read()).toBe("at backup time");
    const kept = listBackups(layout).find((entry) => entry.before_restore)!;
    expect(read(join(layout.folder, kept.name))).toBe("written just before a crash");
  });

  it("rejects a damaged backup file and leaves the database alone", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    write("current");
    const damaged = join(directory, "damaged-copy.db");
    const bytes = readFileSync(join(layout.folder, backup.name));
    bytes.fill(0x41, 100, bytes.length);
    writeFileSync(damaged, bytes);
    const notes = join(directory, "notes.db");
    writeFileSync(notes, "just some text that is long enough to not be a database");

    for (const backupPath of [damaged, notes]) {
      await expect(restoreBackup({ databasePath, backupPath })).rejects.toThrow(/did not pass its check.*Nothing was changed/);
    }
    expect(read()).toBe("current");
    expect(besideDatabase()).toEqual(["damaged-copy.db", "notes.db", "reference.db"]);
    expect(listBackups(layout)).toEqual([backup]);
  });

  it("refuses a missing file, a folder, and the database itself", async () => {
    await expect(restoreBackup({ databasePath, backupPath: join(directory, "absent.db") }))
      .rejects.toThrow(/There is no backup file at/);
    await expect(restoreBackup({ databasePath, backupPath: directory })).rejects.toThrow(/There is no backup file at/);
    const link = join(directory, "link.db");
    symlinkSync(databasePath, link);
    await expect(restoreBackup({ databasePath, backupPath: link })).rejects.toThrow(/is the database itself/);
    await expect(restoreBackup({ databasePath: ":memory:", backupPath: link })).rejects.toThrow(/in memory only/);
    expect(read()).toBe("at backup time");
  });

  it("leaves nothing new behind when a restore onto a new path is refused", async () => {
    const notes = join(directory, "notes.db");
    writeFileSync(notes, "just some text that is long enough to not be a database");
    const fresh = join(directory, "fresh.db");
    await expect(restoreBackup({ databasePath: fresh, backupPath: notes, allowNewDatabase: true }))
      .rejects.toThrow(/Nothing was changed/);
    expect(readdirSync(directory).filter((name) => name !== "backups").sort()).toEqual(["notes.db", "reference.db"]);
  });

  it("never removes a lock file, which another program may already have opened", async () => {
    const notes = join(directory, "notes.db");
    writeFileSync(notes, "just some text that is long enough to not be a database");
    const fresh = join(directory, "fresh.db");
    writeFileSync(`${fresh}.lock`, "");
    await expect(restoreBackup({ databasePath: fresh, backupPath: notes, allowNewDatabase: true }))
      .rejects.toThrow(/Nothing was changed/);
    expect(existsSync(`${fresh}.lock`)).toBe(true);
    expect(besideDatabase()).toEqual(["notes.db", "reference.db"]);
  });

  it("refuses a new path in a folder that does not exist, and creates nothing", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    const input = {
      databasePath: join(directory, "not-yet", "deeper", "reference.db"),
      backupPath: join(layout.folder, backup.name),
      allowNewDatabase: true
    };
    await expect(restoreBackup(input)).rejects.toThrow(/not-yet.*does not exist\. Create it, then restore/s);
    expect(existsSync(join(directory, "not-yet"))).toBe(false);
  });

  it("restores onto a path where no database exists yet", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    mkdirSync(join(directory, "new-home"));
    const fresh = join(directory, "new-home", "reference.db");
    const result = await restoreBackup({
      databasePath: fresh,
      backupPath: join(layout.folder, backup.name),
      allowNewDatabase: true
    });
    expect(result.previous).toEqual({ kept: "none" });
    expect(read(fresh)).toBe("at backup time");
    expect(readdirSync(join(directory, "new-home")).sort()).toEqual(["reference.db", "reference.db.lock"]);
  });

  it("sets an unreadable database aside instead of losing it", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    writeFileSync(databasePath, "a database file that has been overwritten with rubbish");
    writeFileSync(`${databasePath}-wal`, "its log");
    const now = new Date(2026, 11, 26, 10, 0, 0);

    const result = await restoreBackup({ databasePath, backupPath: join(layout.folder, backup.name), now });

    expect(result.previous.kept).toBe("set_aside");
    const aside = (result.previous as { path: string }).path;
    expect(aside).toMatch(/reference\.db\.replaced-2026-12-26-100000[+-]\d{4}$/);
    expect(readFileSync(aside, "utf8")).toBe("a database file that has been overwritten with rubbish");
    expect(readFileSync(`${aside}-wal`, "utf8")).toBe("its log");
    expect(read()).toBe("at backup time");
    expect(listBackups(layout)).toEqual([backup]);
  });

  it("gives the restored database the access the old one had", async () => {
    const backup = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    chmodSync(databasePath, 0o640);
    await restoreBackup({ databasePath, backupPath: join(layout.folder, backup.name) });
    expect(statSync(databasePath).mode & 0o777).toBe(0o640);

    const fresh = join(directory, "fresh.db");
    await restoreBackup({ databasePath: fresh, backupPath: join(layout.folder, backup.name), allowNewDatabase: true });
    expect(statSync(fresh).mode & 0o777).toBe(0o600);
  });

  it("restores a plain copy of a live database file", async () => {
    const rawCopy = join(directory, "raw-copy.db");
    copyFileSync(databasePath, rawCopy);
    write("current");
    await restoreBackup({ databasePath, backupPath: rawCopy });
    expect(read()).toBe("at backup time");
    expect(besideDatabase()).toEqual(["raw-copy.db", "reference.db"]);
  });
});
