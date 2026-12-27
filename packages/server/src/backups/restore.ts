import { existsSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sqliteFileUsesLog, verifySqliteStateDatabase } from "@loyalty-interchange/storage-sqlite";
import { BackupError, explainBackupFailure } from "./errors.js";
import { backupLayout, parseBackupFileName } from "./names.js";
import { claim, restoreRun, unreadableBackup, watchForNewLog } from "./restore-steps.js";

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
  /** Where the files found beside the database's path were moved, so the restored database cannot read them. */
  stale_files: string[];
}

/**
 * Refuses a file that would not restore as itself. SQLite reads any log or
 * journal it finds beside a database, so one beside a file that keeps no log
 * of its own, as every finished backup is, would change what is restored.
 */
function checkBackup(backup: string): void {
  const stray = ["-wal", "-journal"].map((suffix) => `${backup}${suffix}`).find((path) => existsSync(path));
  if (stray && !sqliteFileUsesLog(backup)) {
    throw new BackupError(
      `${backup} has ${stray} beside it. A finished backup never has such a file, and a database with an ` +
      "unfinished change cannot be restored from. If the file does not belong there, move it away, then restore. " +
      "Nothing was changed."
    );
  }
  const tidy = watchForNewLog(backup);
  try {
    if (verifySqliteStateDatabase(backup).stateKeys === 0) throw new Error(`${backup} holds no OpenRegulars data`);
  } catch (error) {
    throw unreadableBackup(error, backup);
  } finally {
    tidy();
  }
}

function explainFailure(error: unknown, databasePath: string, otherwise: string): BackupError {
  const code = (error as { code?: unknown }).code;
  if (!(error instanceof BackupError) && (code === "ENOSPC" || code === "SQLITE_FULL")) {
    return new BackupError("The disk is full, so the restore could not be completed.", error);
  }
  return explainBackupFailure(error, { folder: join(dirname(databasePath), "backups"), databasePath }, otherwise);
}

/** Every reason to refuse a restore, found before anything is created or asked. */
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
  const folder = dirname(layout.databasePath);
  if (!existsSync(folder)) throw new BackupError(`The folder ${folder} does not exist. Create it, then restore.`);
  // Compared as files, not as text: a link or a differently-cased path is still the same database.
  if (current && current.dev === source.dev && current.ino === source.ino) {
    throw new BackupError(`${backup} is the database itself, not a backup of it.`);
  }
  // A server always leaves its lock file, so without one there is none to ask, and asking would create files.
  if (current && existsSync(`${layout.databasePath}.lock`)) {
    try {
      claim(layout.databasePath)();
    } catch (error) {
      throw explainFailure(error, layout.databasePath, "The restore could not start.");
    }
  }
  checkBackup(backup);
  const made = parseBackupFileName(layout, basename(backup));
  return {
    database: layout.databasePath,
    backup,
    ...(made ? { backup_created_at: made.createdAt.toISOString() } : {}),
    backup_modified_at: source.mtime.toISOString(),
    replaces_existing: replacesExisting
  };
}

/**
 * Replaces a stopped server's database with a backup. Refuses while a server
 * or anything else has the database open, checks the file first, and keeps the
 * current database. Everything written after the backup was made is lost from
 * the live database.
 */
export async function restoreBackup(input: RestoreInput): Promise<RestoreResult> {
  const plan = describeRestore(input);
  const run = restoreRun(plan, input.now ?? new Date());
  try {
    for (const [, perform] of run.steps) await perform();
    return run.result();
  } catch (error) {
    run.abandon();
    throw explainFailure(error, plan.database, "The restore could not be completed.");
  } finally {
    run.release();
  }
}
