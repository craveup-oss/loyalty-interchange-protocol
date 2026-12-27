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
  rmdirSync,
  statSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  copySqliteDatabase,
  foldSqliteLog,
  lockSqliteDatabase,
  readsAsSqliteDatabase,
  verifySqliteStateDatabase
} from "@loyalty-interchange/storage-sqlite";
import { createBackup } from "./create.js";
import { BackupError, explainBackupFailure } from "./errors.js";
import { removeDatabaseFile, restoreLeftoverPattern } from "./files.js";
import { backupLayout, fileNameStamp, parseBackupFileName, type BackupLayout } from "./names.js";

export interface RestoreInput {
  databasePath: string;
  backupPath: string;
  now?: Date;
  /** Restoring where no database exists is refused unless this is set: it is usually a mistyped path. */
  allowNewDatabase?: boolean;
}

/** What a restore would do, worked out without changing anything. */
export interface RestorePlan {
  database: string;
  backup: string;
  /** When the backup was made, when its name says so. */
  backup_created_at?: string;
  backup_modified_at: string;
  replaces_existing: boolean;
}

export interface RestoreResult {
  database: string;
  restored_from: string;
  backup_created_at?: string;
  /** What became of the database that was replaced. */
  previous:
    | { kept: "backup"; path: string }
    | { kept: "set_aside"; path: string }
    | { kept: "none" };
}

/** The restore's steps, in order. Between any two, the database at its path is whole: the old one or the new. */
export type RestoreStep = "stage" | "settle" | "keep" | "swap";

type Current = "none" | "settled" | "unreadable";
const errorCode = (error: unknown): string => String((error as { code?: unknown }).code ?? "");
const closedFolder = (code: string): boolean =>
  code.startsWith("SQLITE_READONLY") || code.startsWith("SQLITE_CANTOPEN") || code === "EACCES" || code === "EPERM";

export function describeRestore(input: RestoreInput): RestorePlan {
  const layout = backupLayout(input.databasePath);
  const backup = resolve(input.backupPath);
  const source = statSync(backup, { throwIfNoEntry: false });
  if (!source?.isFile()) throw new BackupError(`There is no backup file at ${backup}.`);
  const current = statSync(layout.databasePath, { throwIfNoEntry: false });
  const replacesExisting = Boolean(current && current.size > 0);
  if (!replacesExisting && !input.allowNewDatabase) {
    throw new BackupError(
      `There is no database at ${layout.databasePath}, so there is nothing to replace. Check the path. ` +
      "To start a new database there from this backup, add --new-database."
    );
  }
  // Compared as files, not as text: a link or a differently-cased path is still the same database.
  if (current && current.dev === source.dev && current.ino === source.ino) {
    throw new BackupError(`${backup} is the database itself, not a backup of it.`);
  }
  const made = parseBackupFileName(layout, basename(backup));
  return {
    database: layout.databasePath,
    backup,
    ...(made ? { backup_created_at: made.createdAt.toISOString() } : {}),
    backup_modified_at: source.mtime.toISOString(),
    replaces_existing: replacesExisting
  };
}

function claim(databasePath: string): () => void {
  try {
    return lockSqliteDatabase(databasePath);
  } catch (error) {
    if (error instanceof Error && error.message.includes("already in use")) {
      throw new BackupError(`OpenRegulars is running on ${databasePath}. Stop the server, then restore.`, error);
    }
    throw error;
  }
}

/** Removes what a killed restore left next to the database. Only ever called while holding the lock. */
function sweepLeftovers(layout: BackupLayout): void {
  const folder = dirname(layout.databasePath);
  const leftover = restoreLeftoverPattern(layout);
  for (const name of readdirSync(folder)) {
    if (leftover.test(name)) rmSync(join(folder, name), { force: true });
  }
}

/**
 * Copies the chosen file next to the database, through SQLite so that a
 * write-ahead log beside it is included, then checks the copy.
 */
async function stage(backup: string, layout: BackupLayout): Promise<string> {
  const staged = join(dirname(layout.databasePath), `.${layout.databaseName}.restore-${randomUUID()}.partial`);
  const hadLog = existsSync(`${backup}-wal`);
  try {
    await copySqliteDatabase(backup, staged);
    if (verifySqliteStateDatabase(staged).stateKeys === 0) throw new Error(`${backup} holds no OpenRegulars data`);
    return staged;
  } catch (error) {
    removeDatabaseFile(staged);
    const why = closedFolder(errorCode(error))
      ? "could not be opened where it is. Copy it into a folder you can write to, then restore from there"
      : "did not pass its check, so it was not restored";
    throw new BackupError(`${backup} ${why}. Nothing was changed.`, error);
  } finally {
    // Reading a file that uses a write-ahead log creates an empty one beside it. Leave the folder as it was.
    if (!hadLog && statSync(`${backup}-wal`, { throwIfNoEntry: false })?.size === 0) {
      rmSync(`${backup}-wal`, { force: true });
      rmSync(`${backup}-shm`, { force: true });
    }
  }
}

/**
 * Makes the current database one complete file by folding its write-ahead log
 * into it. After this no log has to be removed, so the swap is a single rename.
 */
function settleCurrent(layout: BackupLayout): Current {
  if (statSync(layout.databasePath).size === 0) return "none";
  // Asked read-only first: opening an unreadable database for writing would delete its log.
  if (!readsAsSqliteDatabase(layout.databasePath)) return "unreadable";
  try {
    foldSqliteLog(layout.databasePath);
    return "settled";
  } catch (error) {
    const code = errorCode(error);
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
      throw new BackupError("Another program has the database open. Close it, then restore. Nothing was changed.", error);
    }
    if (closedFolder(code)) throw error;
    return "unreadable";
  }
}

/** A second name for the same file where the disk allows it, otherwise a copy. Never overwrites. */
function setAside(layout: BackupLayout, now: Date): string {
  for (let attempt = 1; ; attempt += 1) {
    const aside = `${layout.databasePath}.replaced-${fileNameStamp(now)}${attempt > 1 ? `-${attempt}` : ""}`;
    if (existsSync(aside) || existsSync(`${aside}-wal`)) continue;
    try {
      linkSync(layout.databasePath, aside);
    } catch {
      copyFileSync(layout.databasePath, aside, constants.COPYFILE_EXCL);
    }
    return aside;
  }
}

/**
 * Keeps the database that is about to be replaced, without ever taking it away
 * from its path: as a checked backup when it can be read, otherwise untouched
 * under a second name, with its log moved beside it.
 */
async function keepPrevious(layout: BackupLayout, current: Current, now: Date): Promise<RestoreResult["previous"]> {
  if (current === "none") return { kept: "none" };
  if (current === "settled") {
    try {
      const kept = await createBackup(layout, { now, beforeRestore: true });
      return { kept: "backup", path: join(layout.folder, kept.name) };
    } catch {
      // No room or no access for a copy. A second name needs neither, and loses nothing.
    }
  }
  const aside = setAside(layout, now);
  // What the old database left beside itself would be replayed onto the restored one.
  for (const suffix of ["-wal", "-journal"]) {
    if (existsSync(`${layout.databasePath}${suffix}`)) renameSync(`${layout.databasePath}${suffix}`, `${aside}${suffix}`);
  }
  rmSync(`${layout.databasePath}-shm`, { force: true });
  return { kept: "set_aside", path: aside };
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

async function run(input: RestoreInput, stopAfter?: RestoreStep): Promise<RestoreResult | undefined> {
  const plan = describeRestore(input);
  const folder = dirname(plan.database);
  const places = { folder: join(folder, "backups"), databasePath: plan.database };
  const folderExisted = existsSync(folder);
  let release: () => void;
  try {
    release = claim(plan.database);
  } catch (error) {
    throw explainBackupFailure(error, places, "The restore could not start.");
  }
  // The lock creates a missing database file, so the layout is read after it.
  const layout = backupLayout(plan.database);
  const previousMode = plan.replaces_existing ? statSync(layout.databasePath).mode & 0o777 : undefined;
  const now = input.now ?? new Date();
  let staged: string | undefined;
  let current: Current = "none";
  let previous: RestoreResult["previous"] = { kept: "none" };
  const steps: Array<[RestoreStep, () => Promise<void> | void]> = [
    ["stage", async () => { staged = await stage(plan.backup, layout); }],
    ["settle", () => { current = settleCurrent(layout); }],
    ["keep", async () => { previous = await keepPrevious(layout, current, now); }],
    ["swap", () => { swapIn(staged!, layout, previousMode); }]
  ];
  try {
    sweepLeftovers(layout);
    for (const [step, perform] of steps) {
      await perform();
      if (step === stopAfter) return undefined;
    }
    return {
      database: layout.databasePath,
      restored_from: plan.backup,
      ...(plan.backup_created_at ? { backup_created_at: plan.backup_created_at } : {}),
      previous
    };
  } catch (error) {
    if (staged) removeDatabaseFile(staged);
    throw explainBackupFailure(error, places, "The restore could not be completed.");
  } finally {
    release();
    // A restore onto a new path that did not finish leaves no empty database, lock or folder behind.
    if (!plan.replaces_existing && statSync(layout.databasePath, { throwIfNoEntry: false })?.size === 0) {
      rmSync(layout.databasePath, { force: true });
      rmSync(`${layout.databasePath}.lock`, { force: true });
      if (!folderExisted) rmdirSync(folder);
    }
  }
}

/**
 * Replaces a stopped server's database with a backup. Refuses while a server
 * or anything else has the database open, checks the file first, and keeps the
 * current database. Everything written after the backup was made is lost from
 * the live database.
 */
export async function restoreBackup(input: RestoreInput): Promise<RestoreResult> {
  return (await run(input))!;
}

/**
 * Runs the restore up to and including one step and then stops dead, cleaning
 * up nothing, as a kill at that moment would. Only for tests of what a kill leaves.
 */
export async function restoreBackupUntil(input: RestoreInput, lastStep: RestoreStep): Promise<void> {
  await run(input, lastStep);
}
