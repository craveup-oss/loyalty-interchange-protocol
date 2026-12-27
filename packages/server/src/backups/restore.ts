import { randomUUID } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  lockSqliteDatabase,
  settleSqliteCopy,
  verifySqliteStateDatabase
} from "@loyalty-interchange/storage-sqlite";
import { createBackup } from "./create.js";
import { BackupError } from "./errors.js";
import { removeDatabaseFile } from "./files.js";
import { backupLayout, fileNameStamp, parseBackupFileName, type BackupLayout } from "./names.js";

const OWNER_ONLY = 0o600;

export interface RestoreResult {
  database: string;
  restored_from: string;
  /** When the restored backup was made, when its name says so. */
  backup_created_at?: string;
  /** What became of the database that was replaced. */
  previous:
    | { kept: "backup"; path: string }
    | { kept: "set_aside"; path: string }
    | { kept: "none" };
}

function claim(databasePath: string): () => void {
  try {
    return lockSqliteDatabase(databasePath);
  } catch (error) {
    if (error instanceof Error && error.message.includes("already in use")) {
      throw new BackupError(
        `OpenRegulars is running on ${databasePath}. Stop the server, then restore.`,
        error
      );
    }
    throw error;
  }
}

/** Copies the chosen file next to the database, where it can be checked and then swapped in. */
async function stage(backupPath: string, layout: BackupLayout): Promise<string> {
  const staged = join(dirname(layout.databasePath), `.${layout.databaseName}.restore-${randomUUID()}.partial`);
  try {
    await pipeline(createReadStream(backupPath), createWriteStream(staged, { flags: "wx", mode: OWNER_ONLY }));
    settleSqliteCopy(staged);
    verifySqliteStateDatabase(staged);
    return staged;
  } catch (error) {
    removeDatabaseFile(staged);
    throw new BackupError(`${backupPath} did not pass its check, so it was not restored. Nothing was changed.`, error);
  }
}

/**
 * Keeps the database that is about to be replaced: as a verified backup when it
 * can be read, otherwise by moving the files aside untouched.
 */
async function keepPrevious(layout: BackupLayout, now: Date): Promise<RestoreResult["previous"]> {
  if (statSync(layout.databasePath).size === 0) return { kept: "none" };
  try {
    const kept = await createBackup(layout, { now, beforeRestore: true });
    return { kept: "backup", path: join(layout.folder, kept.name) };
  } catch {
    // Unreadable, or no room for a copy. Moving it needs no space and loses nothing.
    const aside = `${layout.databasePath}.replaced-${fileNameStamp(now)}`;
    renameSync(layout.databasePath, aside);
    if (existsSync(`${layout.databasePath}-wal`)) renameSync(`${layout.databasePath}-wal`, `${aside}-wal`);
    return { kept: "set_aside", path: aside };
  }
}

/**
 * Replaces a stopped server's database with a backup. Refuses while a server
 * holds the database, checks the file first, and keeps the current database.
 * Everything written after the backup was made is lost from the live database.
 */
export async function restoreBackup(input: {
  databasePath: string;
  backupPath: string;
  now?: Date;
}): Promise<RestoreResult> {
  if (input.databasePath === ":memory:") backupLayout(input.databasePath);
  const backupPath = resolve(input.backupPath);
  if (!statSync(backupPath, { throwIfNoEntry: false })?.isFile()) {
    throw new BackupError(`There is no backup file at ${backupPath}.`);
  }
  const existed = existsSync(resolve(input.databasePath));
  const release = claim(input.databasePath);
  // The lock creates a missing database file, so the layout is read after it.
  const layout = backupLayout(input.databasePath);
  try {
    if (realpathSync(backupPath) === layout.databasePath) {
      throw new BackupError(`${backupPath} is the database itself, not a backup of it.`);
    }
    const previousMode = statSync(layout.databasePath).mode & 0o777;
    const staged = await stage(backupPath, layout);
    let previous: RestoreResult["previous"];
    try {
      previous = await keepPrevious(layout, input.now ?? new Date());
      // The old database's log must go first, or SQLite would replay it onto the restored file.
      for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(`${layout.databasePath}${suffix}`, { force: true });
      if (previous.kept !== "none") chmodSync(staged, previousMode);
      renameSync(staged, layout.databasePath);
    } catch (error) {
      removeDatabaseFile(staged);
      throw error;
    }
    const made = parseBackupFileName(layout, basename(backupPath));
    return {
      database: layout.databasePath,
      restored_from: backupPath,
      ...(made ? { backup_created_at: made.createdAt.toISOString() } : {}),
      previous
    };
  } catch (error) {
    // A failed restore onto a new path must not leave the lock's empty file posing as a database.
    if (!existed && statSync(layout.databasePath, { throwIfNoEntry: false })?.size === 0) {
      rmSync(layout.databasePath, { force: true });
    }
    throw error;
  } finally {
    release();
  }
}
