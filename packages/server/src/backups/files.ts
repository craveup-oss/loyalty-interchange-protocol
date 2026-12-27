import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { sqliteFileIsComplete } from "@loyalty-interchange/storage-sqlite";
import { parseBackupFileName, type BackupLayout } from "./names.js";

const DAY_MS = 86_400_000;
const UNFINISHED_PATTERN = /^\.[0-9a-f-]+\.partial(?:-wal|-shm|-journal)?$/;
const COMPANION_SUFFIXES = ["", "-wal", "-shm", "-journal"];

export interface BackupRecord {
  name: string;
  created_at: string;
  size_bytes: number;
  /**
   * Every backup passed a full check before it got its name. This says the
   * file is still whole; a file cut short since then is false.
   */
  verified: boolean;
  /** A copy of the database as it was just before a restore replaced it. */
  before_restore: boolean;
}

export const unfinishedBackupName = (id: string): string => `.${id}.partial`;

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
    verified: sqliteFileIsComplete(path),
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

/**
 * Deletes backups older than the retention, and day-old leftovers of an
 * interrupted backup. A backup goes only when a newer verified one exists, so
 * the newest verified backup is kept however old it is.
 */
export function pruneBackups(layout: BackupLayout, options: { retentionDays: number; now: Date }): string[] {
  const now = options.now.getTime();
  for (const name of folderEntries(layout)) {
    if (!UNFINISHED_PATTERN.test(name)) continue;
    const path = join(layout.folder, name);
    const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (modified !== undefined && modified < now - DAY_MS) rmSync(path, { force: true });
  }

  const backups = listBackups(layout);
  // A copy kept before a restore holds the database that was replaced, so it never counts as the newer backup.
  const newestVerified = backups.find((backup) => backup.verified && !backup.before_restore);
  if (!newestVerified) return [];
  const cutoff = new Date(now - options.retentionDays * DAY_MS).toISOString();
  const expired = backups.filter((backup) =>
    backup.created_at < cutoff && backup.created_at < newestVerified.created_at
  );
  for (const backup of expired) removeDatabaseFile(join(layout.folder, backup.name));
  return expired.map((backup) => backup.name);
}
