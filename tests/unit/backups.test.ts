import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStateStore, copySqliteDatabase } from "@loyalty-interchange/storage-sqlite";
import {
  BackupError,
  backupFileName,
  backupLayout,
  createBackup,
  createDemoPlatform,
  listBackups,
  parseBackupFileName,
  pruneBackups,
  restoreBackup,
  type BackupLayout
} from "@loyalty-interchange/server";

const DAY_MS = 86_400_000;
let directory: string;
let databasePath: string;
let layout: BackupLayout;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "lip-backups-"));
  databasePath = join(directory, "reference.db");
  const store = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
  store.save("first");
  store.close();
  layout = backupLayout(databasePath);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("backup names", () => {
  it("carry the local date and time and read back to the same moment", () => {
    const at = new Date(2026, 11, 26, 3, 0, 7);
    const name = backupFileName(layout, at);
    expect(name).toMatch(/^reference\.db-backup-2026-12-26-030007[+-]\d{4}\.db$/);
    expect(parseBackupFileName(layout, name)).toEqual({ createdAt: at, beforeRestore: false });
    const kept = backupFileName(layout, at, { beforeRestore: true, attempt: 2 });
    expect(kept).toMatch(/-before-restore-2\.db$/);
    expect(parseBackupFileName(layout, kept)).toEqual({ createdAt: at, beforeRestore: true });
  });

  it("ignore anything that is not exactly a backup of this database", () => {
    const name = backupFileName(layout, new Date(2026, 11, 26, 3, 0, 0));
    for (const other of [
      `../${name}`,
      `backups/${name}`,
      name.replace("reference", "other"),
      name.replace(".db", ".db-wal"),
      name.replace("-12-26-", "-13-41-"),
      `.${name}.partial`,
      "last-failure.json",
      ""
    ]) {
      expect(parseBackupFileName(layout, other), other).toBeUndefined();
    }
  });

  it("never mix two databases that differ only in their ending", async () => {
    const sibling = join(directory, "reference.sqlite");
    const store = new SqliteStateStore<string>({ path: sibling, key: "seed" });
    store.save("sibling");
    store.close();
    const siblingLayout = backupLayout(sibling);
    const now = new Date(2026, 11, 26, 3, 0, 0);
    const siblingOld = await createBackup(siblingLayout, { now: new Date(2026, 10, 1, 3, 0, 0) });
    const mine = await createBackup(layout, { now });

    expect(parseBackupFileName(layout, siblingOld.name)).toBeUndefined();
    expect(pruneBackups(layout, { retentionDays: 14, now })).toEqual([]);
    expect(listBackups(siblingLayout)).toEqual([siblingOld]);
    expect(listBackups(layout)).toEqual([mine]);
  });

  it("keep backups beside the real database, even through a link", () => {
    expect(layout.folder).toBe(join(layout.databasePath, "..", "backups"));
    expect(layout.databaseName).toBe("reference.db");
    expect(() => backupLayout(":memory:")).toThrow(/nothing to back up/i);
  });
});

describe("createBackup", () => {
  it("writes one verified, owner-only file named for the time it was made", async () => {
    const at = new Date(2026, 11, 26, 3, 0, 0);
    const record = await createBackup(layout, { now: at });

    expect(record).toEqual({
      name: backupFileName(layout, at),
      created_at: at.toISOString(),
      size_bytes: statSync(join(layout.folder, record.name)).size,
      complete: true,
      before_restore: false
    });
    expect(readdirSync(layout.folder)).toEqual([record.name]);
    expect(mode(join(layout.folder, record.name))).toBe(0o600);
    expect(mode(layout.folder)).toBe(0o700);
    expect(listBackups(layout)).toEqual([record]);

    const copy = new SqliteStateStore<string>({ path: join(layout.folder, record.name), key: "seed" });
    expect(copy.load()).toBe("first");
    copy.close();
  });

  it("never overwrites a backup made in the same second", async () => {
    const at = new Date(2026, 11, 26, 3, 0, 0);
    const first = await createBackup(layout, { now: at });
    const second = await createBackup(layout, { now: at });
    expect(second.name).not.toBe(first.name);
    expect(listBackups(layout).map((backup) => backup.name).sort()).toEqual([first.name, second.name].sort());
  });

  it("throws away a corrupted copy and reports it", async () => {
    const corrupting = async (source: string, destination: string): Promise<void> => {
      await copySqliteDatabase(source, destination);
      const bytes = readFileSync(destination);
      bytes.fill(0x41, 100, bytes.length);
      writeFileSync(destination, bytes);
    };
    await expect(createBackup(layout, { now: new Date(), copy: corrupting }))
      .rejects.toThrow(/did not pass its check/);
    expect(readdirSync(layout.folder)).toEqual([]);
    expect(listBackups(layout)).toEqual([]);
  });

  it("creates nothing when the database is missing", async () => {
    rmSync(databasePath);
    await expect(createBackup(layout, { now: new Date() })).rejects.toThrow(/database file is missing/);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("leaves nothing behind when the copy itself fails", async () => {
    writeFileSync(databasePath, "overwritten with something that is not a database");
    await expect(createBackup(layout, { now: new Date() })).rejects.toThrow(/reference\.db is damaged and could not be read/);
    expect(readdirSync(layout.folder)).toEqual([]);
  });

  it("says the disk is full, or the folder is closed to it, when SQLite is the one to notice", async () => {
    const failing = (code: string, message: string) => async (): Promise<void> => {
      throw Object.assign(new Error(message), { code });
    };
    const full = await createBackup(layout, { now: new Date(), copy: failing("SQLITE_FULL", "database or disk is full") })
      .catch((error) => error);
    expect(full).toMatchObject({ message: "The disk is full, so the backup could not be saved.", detail: "database or disk is full" });
    await expect(createBackup(layout, { now: new Date(), copy: failing("SQLITE_READONLY", "attempt to write a readonly database") }))
      .rejects.toThrow(/not allowed to write/);
    await expect(createBackup(layout, { now: new Date(), copy: failing("SQLITE_BUSY", "database is locked") }))
      .rejects.toThrow(/Another program is using/);
  });

  it("refuses to call an empty database a backup", async () => {
    const empty = join(directory, "empty.db");
    new SqliteStateStore<string>({ path: empty, key: "unused" }).close();
    const emptyLayout = backupLayout(empty);
    await expect(createBackup(emptyLayout, { now: new Date() })).rejects.toThrow(/no OpenRegulars data in it yet/);
    expect(listBackups(emptyLayout)).toEqual([]);
  });

  it("gives a plain reason for a folder it may not write to, a full disk, and anything else", async () => {
    const failing = (code: string) => async (): Promise<void> => {
      throw Object.assign(new Error(`${code}: low-level detail`), { code });
    };
    await expect(createBackup(layout, { now: new Date(), copy: failing("EACCES") }))
      .rejects.toThrow(/not allowed to write to .*backups/);
    await expect(createBackup(layout, { now: new Date(), copy: failing("ENOSPC") }))
      .rejects.toThrow(/disk is full/);
    const unknown = await createBackup(layout, { now: new Date(), copy: failing("EIO") }).catch((error) => error);
    expect(unknown).toBeInstanceOf(BackupError);
    expect(unknown).toMatchObject({ message: "The backup could not be made.", detail: "EIO: low-level detail" });
  });

  it("leaves an existing backups folder with the access its owner chose", async () => {
    mkdirSync(layout.folder, { mode: 0o750 });
    chmodSync(layout.folder, 0o750);
    const record = await createBackup(layout, { now: new Date() });
    expect(mode(layout.folder)).toBe(0o750);
    expect(mode(join(layout.folder, record.name))).toBe(0o600);
  });
});

describe("listBackups", () => {
  it("lists newest first and marks a file that lost its end as incomplete", async () => {
    const older = await createBackup(layout, { now: new Date(2026, 11, 24, 3, 0, 0) });
    const newer = await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) });
    writeFileSync(join(layout.folder, "notes.txt"), "not a backup");
    truncateSync(join(layout.folder, newer.name), 2_048);

    expect(listBackups(layout)).toEqual([
      { ...newer, size_bytes: 2_048, complete: false },
      older
    ]);
  });

  it("is empty before the first backup", () => {
    expect(listBackups(layout)).toEqual([]);
  });
});

describe("pruneBackups", () => {
  const now = new Date(2026, 11, 26, 3, 0, 0);
  const daysAgo = (days: number): Date => new Date(now.getTime() - days * DAY_MS);

  it("removes backups older than the retention once a newer verified one exists", async () => {
    const ancient = await createBackup(layout, { now: daysAgo(30) });
    const old = await createBackup(layout, { now: daysAgo(15) });
    const recent = await createBackup(layout, { now: daysAgo(13) });
    const today = await createBackup(layout, { now });

    expect(pruneBackups(layout, { retentionDays: 14, now }).sort()).toEqual([ancient.name, old.name].sort());
    expect(listBackups(layout)).toEqual([today, recent]);
  });

  it("never removes the only verified backup, however old", async () => {
    const only = await createBackup(layout, { now: daysAgo(90) });
    expect(pruneBackups(layout, { retentionDays: 14, now })).toEqual([]);

    const damaged = await createBackup(layout, { now: daysAgo(1) });
    truncateSync(join(layout.folder, damaged.name), 1_024);
    expect(pruneBackups(layout, { retentionDays: 14, now })).toEqual([]);
    expect(listBackups(layout).map((backup) => backup.name)).toEqual([damaged.name, only.name]);
  });

  it("removes an old damaged file but keeps everything when no good backup exists", async () => {
    const damaged = await createBackup(layout, { now: daysAgo(40) });
    truncateSync(join(layout.folder, damaged.name), 1_024);
    expect(pruneBackups(layout, { retentionDays: 14, now })).toEqual([]);

    const good = await createBackup(layout, { now });
    expect(pruneBackups(layout, { retentionDays: 14, now })).toEqual([damaged.name]);
    expect(listBackups(layout)).toEqual([good]);
  });

  it("does not let a pre-restore copy stand in for a newer backup", async () => {
    const real = await createBackup(layout, { now: daysAgo(20) });
    const kept = await createBackup(layout, { now: daysAgo(1), beforeRestore: true });
    expect(pruneBackups(layout, { retentionDays: 14, now })).toEqual([]);
    expect(listBackups(layout)).toEqual([kept, real]);

    const oldCopy = await createBackup(layout, { now: daysAgo(18), beforeRestore: true });
    const today = await createBackup(layout, { now });
    expect(pruneBackups(layout, { retentionDays: 14, now }).sort()).toEqual([real.name, oldCopy.name].sort());
    expect(listBackups(layout)).toEqual([today, kept]);
  });

  it("does not count a newer backup that fails the full check", async () => {
    const real = await createBackup(layout, { now: daysAgo(20) });
    const damaged = await createBackup(layout, { now });
    const path = join(layout.folder, damaged.name);
    const bytes = readFileSync(path);
    bytes.fill(0x41, 200, bytes.length);
    writeFileSync(path, bytes);
    expect(listBackups(layout)[0]).toMatchObject({ name: damaged.name, complete: true });

    expect(pruneBackups(layout, { retentionDays: 14, now })).toEqual([]);
    expect(listBackups(layout).map((backup) => backup.name)).toEqual([damaged.name, real.name]);
  });

  it("clears out day-old leftovers of an interrupted backup, and nothing else", async () => {
    await createBackup(layout, { now });
    const stale = join(layout.folder, ".0b6f3c1e.partial");
    const fresh = join(layout.folder, ".7d2a9e44.partial");
    const notes = join(layout.folder, "notes.txt");
    for (const path of [stale, fresh, notes]) writeFileSync(path, "x");
    const twoDaysAgo = daysAgo(2);
    utimesSync(stale, twoDaysAgo, twoDaysAgo);
    utimesSync(fresh, now, now);
    utimesSync(notes, twoDaysAgo, twoDaysAgo);

    pruneBackups(layout, { retentionDays: 14, now });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(notes)).toBe(true);
  });

  it("clears out a day-old staged copy that a killed restore left beside the database", async () => {
    await createBackup(layout, { now });
    const old = join(directory, ".reference.db.restore-3f2b8c1e-0000-4000-8000-000000000000.partial");
    const recent = join(directory, ".reference.db.restore-7d2a9e44-0000-4000-8000-000000000000.partial");
    const sibling = join(directory, ".other.db.restore-3f2b8c1e-0000-4000-8000-000000000000.partial");
    for (const path of [old, recent, sibling]) writeFileSync(path, "x");
    for (const path of [old, sibling]) utimesSync(path, daysAgo(2), daysAgo(2));
    utimesSync(recent, now, now);

    pruneBackups(layout, { retentionDays: 14, now });
    expect([old, recent, sibling].map((path) => existsSync(path))).toEqual([false, true, true]);
  });
});

describe("a backup taken while guests are being written", () => {
  const GUESTS_BEFORE = 40;

  it("restores to a consistent state with guest profiles and campaigns", async () => {
    // Larger than one copy step, so the copy spans several turns and writes land inside it.
    const padding = new SqliteStateStore<string>({ path: databasePath, key: "padding" });
    padding.save("x".repeat(12_000_000));
    padding.close();
    const platform = await createDemoPlatform({ databasePath, reset: true, seed: false });
    const addGuest = (index: number) => platform.customerData.upsertProfile({
      member_id: `member-${String(index).padStart(4, "0")}`,
      display_name: `Guest ${index}`,
      email: `guest-${index}@example.test`,
      attributes: { note: "x".repeat(50_000) },
      consent: { marketing: index % 2 === 0, source: "signup-form" }
    });
    for (let index = 0; index < GUESTS_BEFORE; index += 1) await addGuest(index);
    const segment = await platform.campaigns.upsertSegment({ name: "First guests", member_ids: ["member-0000"] });
    const campaign = await platform.campaigns.upsertCampaign({
      name: "Welcome back",
      reward_id: "five-off",
      segment_id: segment.segment_id
    });

    let written = GUESTS_BEFORE;
    let writing = true;
    const writer = (async () => {
      while (writing) {
        await addGuest(written);
        written += 1;
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const during = { start: 0, end: 0 };
    const record = await createBackup(layout, {
      now: new Date(),
      copy: async (source, destination) => {
        during.start = written;
        await copySqliteDatabase(source, destination);
        during.end = written;
      }
    });
    writing = false;
    await writer;
    await platform.close();
    expect(during.end).toBeGreaterThan(during.start);

    await restoreBackup({ databasePath, backupPath: join(layout.folder, record.name) });
    const restored = await createDemoPlatform({ databasePath, seed: false });
    try {
      const profiles = restored.customerData.listProfiles();
      const members = new Set(restored.engine.inspectAdmin().members.map(({ member }) => member.member_id));
      expect(profiles.length).toBeGreaterThanOrEqual(during.start);
      expect(profiles.length).toBeLessThanOrEqual(during.end + 1);
      expect(profiles.every((profile) => members.has(profile.member_id))).toBe(true);
      expect(profiles.find((profile) => profile.member_id === "member-0039")).toMatchObject({
        email: "guest-39@example.test",
        consent: { marketing: false }
      });
      expect(restored.campaigns.snapshot().campaigns).toEqual([
        expect.objectContaining({ campaign_id: campaign.campaign_id, name: "Welcome back" })
      ]);
    } finally {
      await restored.close();
    }
  }, 30_000);
});
