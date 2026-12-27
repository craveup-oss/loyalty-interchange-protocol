import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { copySqliteDatabase, verifySqliteStateDatabase } from "@loyalty-interchange/storage-sqlite";
import { backupRecord, removeDatabaseFile, unfinishedBackupName, type BackupRecord } from "./files.js";
import { backupFileName, type BackupLayout } from "./names.js";

const OWNER_ONLY_FILE = 0o600;
const OWNER_ONLY_FOLDER = 0o700;
const NAME_ATTEMPTS = 50;

/** A backup that was not made. The message is the plain reason shown to the owner. */
export class BackupError extends Error {
  /** The underlying message, for whoever looks after the server. */
  public readonly detail: string | undefined;

  public constructor(reason: string, cause?: unknown) {
    super(reason, cause === undefined ? undefined : { cause });
    this.name = "BackupError";
    this.detail = cause instanceof Error ? cause.message : undefined;
  }
}

export interface CreateBackupOptions {
  now: Date;
  beforeRestore?: boolean;
  /** Replaces the online copy. Tests use it to damage a copy before it is checked. */
  copy?: (sourcePath: string, destinationPath: string) => Promise<void>;
}

function failure(layout: BackupLayout, error: unknown): BackupError {
  if (error instanceof BackupError) return error;
  const code = (error as { code?: unknown }).code;
  if (code === "ENOSPC") return new BackupError("The disk is full, so the backup could not be saved.", error);
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    return new BackupError(`OpenRegulars is not allowed to write to the backups folder (${layout.folder}).`, error);
  }
  return new BackupError("The backup could not be made.", error);
}

function ensureFolder(layout: BackupLayout): void {
  // An existing folder keeps the access its owner gave it.
  if (mkdirSync(layout.folder, { recursive: true, mode: OWNER_ONLY_FOLDER }) !== undefined) {
    chmodSync(layout.folder, OWNER_ONLY_FOLDER);
  }
}

/** Claims an unused backup name. Two processes can never claim the same one. */
function reserveName(layout: BackupLayout, options: CreateBackupOptions): string {
  for (let attempt = 1; attempt <= NAME_ATTEMPTS; attempt += 1) {
    const name = backupFileName(layout, options.now, {
      attempt,
      ...(options.beforeRestore ? { beforeRestore: true } : {})
    });
    try {
      closeSync(openSync(join(layout.folder, name), "wx", OWNER_ONLY_FILE));
      return name;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Too many backups were made in the same second");
}

/**
 * Copies the database while it may be in use, checks the copy, and only then
 * gives it a backup name. A copy that fails its check is removed, so nothing
 * unverified is ever listed.
 */
export async function createBackup(layout: BackupLayout, options: CreateBackupOptions): Promise<BackupRecord> {
  const copy = options.copy ?? copySqliteDatabase;
  let unfinished: string | undefined;
  try {
    // Checked before anything is created, so a mistyped path leaves no folders behind.
    if (!existsSync(layout.databasePath)) {
      throw new BackupError(`The database file is missing (${layout.databasePath}).`);
    }
    ensureFolder(layout);
    unfinished = join(layout.folder, unfinishedBackupName(randomUUID()));
    await copy(layout.databasePath, unfinished);
    try {
      verifySqliteStateDatabase(unfinished);
    } catch (error) {
      throw new BackupError("The copy did not pass its check, so it was thrown away.", error);
    }
    chmodSync(unfinished, OWNER_ONLY_FILE);
    const name = reserveName(layout, options);
    try {
      renameSync(unfinished, join(layout.folder, name));
    } catch (error) {
      rmSync(join(layout.folder, name), { force: true });
      throw error;
    }
    return backupRecord(layout, name)!;
  } catch (error) {
    if (unfinished) removeDatabaseFile(unfinished);
    throw failure(layout, error);
  }
}
