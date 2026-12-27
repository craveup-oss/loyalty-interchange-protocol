import { readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { sqliteFileIsComplete, verifySqliteStateDatabase } from "@loyalty-interchange/storage-sqlite";
import { parseBackupFileName, type BackupLayout } from "./names.js";

const DAY_MS = 86_400_000;
const UNFINISHED_PATTERN = /^\.[0-9a-f-]+\.partial(?:-wal|-shm|-journal)?$/;
const COMPANION_SUFFIXES = ["", "-wal", "-shm", "-journal"];

export interface BackupRecord {
  name: string;
  created_at: string;
  size_bytes: number;
  /**
   * The file still has the length its own header promises. Every backup passed
   * a full check before it got its name; this cheap one only notices a file
   * cut short since. It says nothing about damage that kept the length.
   */
  complete: boolean;
  /** A copy of the database as it was just before a restore replaced it. */
  before_restore: boolean;
}

export const unfinishedBackupName = (id: string): string => `.${id}.partial`;

/** Matches what a killed restore leaves next to this database: a staged copy and its companions. */
export function restoreLeftoverPattern(layout: BackupLayout): RegExp {
  const name = layout.databaseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\.${name}\\.restore-[0-9a-f-]+\\.partial(?:-wal|-shm|-journal)?$`);
}

function folderEntries(layout: BackupLayout): string[] {
  try {
    return readdirSync(layout.folder);
  } catch (error) {
    // No folder yet, or something else in its place: either way there are no backups.
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

/** Removes a file and anything SQLite may have left beside it. */
export function removeDatabaseFile(path: string): void {
  for (const suffix of COMPANION_SUFFIXES) rmSync(`${path}${suffix}`, { force: true });
}

export function backupRecord(layout: BackupLayout, name: string): BackupRecord | undefined {
  const parsed = parseBackupFileName(layout, name);
  if (!parsed) return undefined;
  const path = join(layout.folder, name);
  const stats = statSync(path, { throwIfNoEntry: false });
  if (!stats?.isFile()) return undefined;
  return {
    name,
    created_at: parsed.createdAt.toISOString(),
    size_bytes: stats.size,
    complete: sqliteFileIsComplete(path),
    before_restore: parsed.beforeRestore
  };
}

/** This database's backups, newest first. Other files in the folder are ignored. */
export function listBackups(layout: BackupLayout): BackupRecord[] {
  return folderEntries(layout)
    .map((name) => backupRecord(layout, name))
    .filter((record): record is BackupRecord => record !== undefined)
    .sort((left, right) =>
      right.created_at.localeCompare(left.created_at) || right.name.localeCompare(left.name)
    );
}

/** Whether a backup passes the full check: a sound database that holds OpenRegulars data. */
export type BackupCheck = (backup: BackupRecord) => boolean;

/**
 * The full check, remembered per file until the file changes, so asking about
 * the same backup again costs nothing. `trust` records a backup that has just
 * passed the check as it was made.
 */
export function rememberedBackupCheck(layout: BackupLayout): BackupCheck & { trust(backup: BackupRecord): void } {
  const results = new Map<string, boolean>();
  const key = (backup: BackupRecord): string => {
    const stats = statSync(join(layout.folder, backup.name), { throwIfNoEntry: false });
    return `${backup.name}:${stats?.size}:${stats?.mtimeMs}`;
  };
  const check = (backup: BackupRecord): boolean => {
    const id = key(backup);
    const known = results.get(id);
    if (known !== undefined) return known;
    let sound = false;
    try {
      sound = verifySqliteStateDatabase(join(layout.folder, backup.name)).stateKeys > 0;
    } catch {
      // Not a sound database: the answer is simply no.
    }
    results.set(id, sound);
    return sound;
  };
  return Object.assign(check, { trust: (backup: BackupRecord) => { results.set(key(backup), true); } });
}

/** A backup dated this far ahead of the clock is treated as not made yet. */
const CLOCK_SLACK_MS = 5 * 60_000;

/**
 * The newest backup that can be relied on: whole, passing the full check, not
 * a copy kept before a restore, and not dated in the future (which happens
 * when the server's clock was wrong, and would hide every later failure).
 */
export function newestGoodBackup(backups: BackupRecord[], now: Date, isGood: BackupCheck): BackupRecord | undefined {
  const latest = new Date(now.getTime() + CLOCK_SLACK_MS).toISOString();
  return backups.find((backup) =>
    backup.complete && !backup.before_restore && backup.created_at <= latest && isGood(backup)
  );
}

/**
 * Deletes backups older than the retention, and day-old leftovers of an
 * interrupted backup or restore. A backup goes only when a newer one that passes the full
 * check exists, so the newest good backup is kept however old it is. A copy
 * kept before a restore never counts as that newer backup.
 */
export function pruneBackups(
  layout: BackupLayout,
  options: { retentionDays: number; now: Date; isGood?: BackupCheck }
): string[] {
  const now = options.now.getTime();
  const removeIfStale = (folder: string, names: string[], pattern: RegExp): void => {
    for (const name of names) {
      if (!pattern.test(name)) continue;
      const modified = statSync(join(folder, name), { throwIfNoEntry: false })?.mtimeMs;
      if (modified !== undefined && modified < now - DAY_MS) rmSync(join(folder, name), { force: true });
    }
  };
  removeIfStale(layout.folder, folderEntries(layout), UNFINISHED_PATTERN);
  const beside = dirname(layout.databasePath);
  removeIfStale(beside, readdirSync(beside), restoreLeftoverPattern(layout));

  const backups = listBackups(layout);
  const isGood = options.isGood ?? rememberedBackupCheck(layout);
  const newestGood = backups.find((backup) => backup.complete && !backup.before_restore && isGood(backup));
  if (!newestGood) return [];
  const cutoff = new Date(now - options.retentionDays * DAY_MS).toISOString();
  const expired = backups.filter((backup) =>
    backup.created_at < cutoff && backup.created_at < newestGood.created_at
  );
  for (const backup of expired) removeDatabaseFile(join(layout.folder, backup.name));
  return expired.map((backup) => backup.name);
}
