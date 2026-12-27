import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  copySqliteDatabase,
  foldSqliteLog,
  lockSqliteDatabase,
  readsAsSqliteDatabase,
  verifySqliteStateDatabase
} from "@loyalty-interchange/storage-sqlite";
import { createBackup } from "./create.js";
import { BackupError } from "./errors.js";
import { removeDatabaseFile, restoreLeftoverPattern } from "./files.js";
import { backupLayout, fileNameStamp, type BackupLayout } from "./names.js";
import type { RestorePlan, RestoreResult } from "./restore.js";

/**
 * The restore's steps, in order. Between any two, what is at the database's
 * path is the old database, whole, or the restored one, and nothing beside it
 * that the old one left can be read into the restored one.
 */
export type RestoreStep = "stage" | "claim" | "keep" | "swap";

export interface RestoreRun {
  steps: Array<[RestoreStep, () => Promise<void> | void]>;
  result(): RestoreResult;
  /** Removes what an unfinished run made. */
  abandon(): void;
  /** Lets go of the database, as the end of the process also would. */
  release(): void;
}

type Kept = Pick<RestoreResult, "previous" | "stale_files">;
/** What SQLite reads from beside a database when it opens it. */
const SIDE_FILES = ["-journal", "-shm", "-wal"];
const errorCode = (error: unknown): string => String((error as { code?: unknown }).code ?? "");
const cannotOpen = (code: string): boolean => code.startsWith("SQLITE_READONLY") || code.startsWith("SQLITE_CANTOPEN");
const notAllowed = (code: string): boolean => ["EACCES", "EPERM", "EROFS"].includes(code);
const inUse = (code: string): boolean => code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";

export function claim(databasePath: string): () => void {
  try {
    return lockSqliteDatabase(databasePath);
  } catch (error) {
    if (error instanceof Error && error.message.includes("already in use")) {
      throw new BackupError(`OpenRegulars is running on ${databasePath}. Stop the server, then restore.`);
    }
    throw error;
  }
}

/**
 * Reading a database that keeps a write-ahead log creates an empty one beside
 * it. The returned function removes it again, so the folder is left as it was.
 */
export function watchForNewLog(backup: string): () => void {
  const hadLog = existsSync(`${backup}-wal`);
  return () => {
    if (hadLog || statSync(`${backup}-wal`, { throwIfNoEntry: false })?.size !== 0) return;
    rmSync(`${backup}-wal`, { force: true });
    rmSync(`${backup}-shm`, { force: true });
  };
}

/** Why a file could not be read as a backup, by what stood in the way. */
export function unreadableBackup(error: unknown, backup: string): BackupError {
  const code = errorCode(error);
  let why = "did not pass its check, so it was not restored";
  if (code === "SQLITE_READONLY_ROLLBACK") why = "has an unfinished change beside it and cannot be read as it is";
  else if (cannotOpen(code)) {
    why = "could not be opened where it is. Check that you may read it, or copy it into a folder you can write to " +
      "and restore from there";
  } else if (inUse(code)) why = "is in use by another program. Close that program, then restore";
  return new BackupError(`${backup} ${why}. Nothing was changed.`, error);
}

/**
 * Copies the chosen file next to the database, through SQLite so that its own
 * write-ahead log is included, then checks the copy. Needs no claim on the
 * database: it writes only a new file of its own.
 */
export async function stage(backup: string, layout: BackupLayout): Promise<string> {
  const folder = dirname(layout.databasePath);
  const staged = join(folder, `.${layout.databaseName}.restore-${randomUUID()}.partial`);
  const tidy = watchForNewLog(backup);
  try {
    await copySqliteDatabase(backup, staged);
    if (verifySqliteStateDatabase(staged).stateKeys === 0) throw new Error(`${backup} holds no OpenRegulars data`);
    return staged;
  } catch (error) {
    removeDatabaseFile(staged);
    const code = errorCode(error);
    if (code === "ENOSPC" || code === "SQLITE_FULL") {
      throw new BackupError("The disk is full, so the backup could not be copied in. Nothing was changed.", error);
    }
    // The file system refuses only the new file; SQLite reports trouble with the backup under its own codes.
    if (notAllowed(code)) {
      throw new BackupError(
        `OpenRegulars is not allowed to write to ${folder}. Check who owns that folder and try again. Nothing was changed.`,
        error
      );
    }
    throw unreadableBackup(error, backup);
  } finally {
    tidy();
  }
}

/** Removes what a killed restore left next to the database. Only ever called while holding the claim. */
function sweepLeftovers(layout: BackupLayout, staged: string): void {
  const folder = dirname(layout.databasePath);
  const leftover = restoreLeftoverPattern(layout);
  for (const name of readdirSync(folder)) {
    if (leftover.test(name) && !name.startsWith(basename(staged))) rmSync(join(folder, name), { force: true });
  }
}

/**
 * Makes the current database one complete file by folding its write-ahead log
 * into it, losing nothing. False when SQLite cannot read the database at all.
 */
function foldCurrent(layout: BackupLayout): boolean {
  // Asked read-only first: opening an unreadable database for writing would delete its log.
  if (!readsAsSqliteDatabase(layout.databasePath)) return false;
  try {
    foldSqliteLog(layout.databasePath);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (inUse(code)) {
      throw new BackupError("Another program has the database open. Close it, then restore. Nothing was changed.", error);
    }
    if (cannotOpen(code) || notAllowed(code)) throw error;
    return false;
  }
}

function unusedAsideName(layout: BackupLayout, now: Date): string {
  for (let attempt = 1; ; attempt += 1) {
    const aside = `${layout.databasePath}.replaced-${fileNameStamp(now)}${attempt > 1 ? `-${attempt}` : ""}`;
    if (!["", ...SIDE_FILES].some((suffix) => existsSync(`${aside}${suffix}`))) return aside;
  }
}

/** Keeps the main file without taking it from its path: as a checked backup, or else untouched under a second name. */
async function keepMain(layout: BackupLayout, now: Date, aside: string): Promise<RestoreResult["previous"]> {
  if (statSync(layout.databasePath).size === 0) return { kept: "none" };
  if (foldCurrent(layout)) {
    try {
      const kept = await createBackup(layout, { now, beforeRestore: true });
      return { kept: "backup", path: join(layout.folder, kept.name) };
    } catch {
      // No room or no access for a copy. A second name needs neither, and loses nothing.
    }
  }
  try {
    linkSync(layout.databasePath, aside);
  } catch {
    copyFileSync(layout.databasePath, aside, constants.COPYFILE_EXCL);
  }
  return { kept: "set_aside", path: aside };
}

/**
 * Keeps what is about to be replaced, then clears the path's side files by
 * moving them beside the second name. SQLite reads a log or journal it finds
 * beside any database, so one left here would be read into the restored file.
 * This runs on every path: with a database, without one, and with an empty one.
 */
export async function keepPrevious(layout: BackupLayout, now: Date): Promise<Kept> {
  const aside = unusedAsideName(layout, now);
  const previous = await keepMain(layout, now, aside);
  const stale: string[] = [];
  for (const suffix of SIDE_FILES) {
    if (!existsSync(`${layout.databasePath}${suffix}`)) continue;
    renameSync(`${layout.databasePath}${suffix}`, `${aside}${suffix}`);
    stale.push(`${aside}${suffix}`);
  }
  return { previous, stale_files: stale };
}

function flush(path: string): void {
  try {
    const file = openSync(path, "r");
    try {
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
  } catch {
    // Some systems cannot flush a folder. The rename has still happened.
  }
}

/** The one step that changes what is at the database's path. */
function swapIn(staged: string, layout: BackupLayout, previousMode: number | undefined): void {
  flush(staged);
  renameSync(staged, layout.databasePath);
  // After the rename, so a staged file is never more open than owner-only.
  if (previousMode !== undefined) chmodSync(layout.databasePath, previousMode);
  flush(dirname(layout.databasePath));
}

export function restoreRun(plan: RestorePlan, now: Date): RestoreRun {
  const existed = existsSync(plan.database);
  const previousMode = plan.replaces_existing ? statSync(plan.database).mode & 0o777 : undefined;
  let layout = backupLayout(plan.database);
  let staged: string | undefined;
  let release = (): void => undefined;
  let kept: Kept = { previous: { kept: "none" }, stale_files: [] };
  return {
    steps: [
      ["stage", async () => { staged = await stage(plan.backup, layout); }],
      ["claim", () => {
        release = claim(plan.database);
        // The claim creates a missing database file, so links in its path resolve only now.
        layout = backupLayout(plan.database);
        sweepLeftovers(layout, staged!);
      }],
      ["keep", async () => { kept = await keepPrevious(layout, now); }],
      ["swap", () => {
        swapIn(staged!, layout, previousMode);
        staged = undefined;
      }]
    ],
    result: () => ({
      database: layout.databasePath,
      restored_from: plan.backup,
      ...(plan.backup_created_at ? { backup_created_at: plan.backup_created_at } : {}),
      ...kept
    }),
    abandon: () => {
      if (staged) removeDatabaseFile(staged);
      // The claim made an empty file where there was none. Its lock file stays: another program may have opened it.
      if (!existed && statSync(layout.databasePath, { throwIfNoEntry: false })?.size === 0) rmSync(layout.databasePath);
    },
    release: () => release()
  };
}
