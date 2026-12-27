/** A backup or restore that did not happen. The message is the plain reason shown to the owner. */
export class BackupError extends Error {
  /** The underlying message, for whoever looks after the server. */
  public readonly detail: string | undefined;

  public constructor(reason: string, cause?: unknown) {
    super(reason, cause === undefined ? undefined : { cause });
    this.name = "BackupError";
    this.detail = cause instanceof Error ? cause.message : undefined;
  }
}

const NOT_ALLOWED = new Set(["EACCES", "EPERM", "EROFS", "SQLITE_PERM", "SQLITE_AUTH"]);
const IN_USE = new Set(["SQLITE_BUSY", "SQLITE_LOCKED", "EBUSY"]);
const DAMAGED = new Set(["SQLITE_CORRUPT", "SQLITE_NOTADB"]);

/**
 * Turns a file-system or SQLite error into a plain reason. SQLite reports a
 * full disk and a closed folder with its own codes, never ENOSPC or EACCES.
 */
export function explainBackupFailure(
  error: unknown,
  places: { folder: string; databasePath: string },
  otherwise: string
): BackupError {
  if (error instanceof BackupError) return error;
  const raw = (error as { code?: unknown }).code;
  const code = typeof raw === "string" ? raw : "";
  if (code === "ENOSPC" || code === "SQLITE_FULL") {
    return new BackupError("The disk is full, so the backup could not be saved.", error);
  }
  if (NOT_ALLOWED.has(code) || code.startsWith("SQLITE_READONLY") || code.startsWith("SQLITE_CANTOPEN")) {
    return new BackupError(
      `OpenRegulars is not allowed to write to ${places.folder}, or to the folder that holds ${places.databasePath}. ` +
      "Check who owns them and try again.",
      error
    );
  }
  if (IN_USE.has(code)) {
    return new BackupError("Another program is using the database or the backup file. Close it and try again.", error);
  }
  if (DAMAGED.has(code) || code.startsWith("SQLITE_CORRUPT")) {
    return new BackupError(`${places.databasePath} is damaged and could not be read.`, error);
  }
  return new BackupError(otherwise, error);
}
