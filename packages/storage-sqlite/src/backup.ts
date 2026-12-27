import { closeSync, existsSync, openSync, readSync, rmSync, statSync } from "node:fs";
import Database from "better-sqlite3";

const PAGES_PER_STEP = 2_048;
const ALL_REMAINING_PAGES = 0x7fffffff;
const HEADER_BYTES = 100;
const HEADER_MAGIC = "SQLite format 3\u0000";
const WRITE_AHEAD_LOG_FORMAT = 2;
const STATE_TABLE = "lip_state";
const STATE_COLUMNS = ["state_key", "value", "updated_at"];
const OWNER_ONLY = 0o600;
const COMPANION_SUFFIXES = ["", "-wal", "-shm", "-journal"];

/**
 * Copies a database that may be in use, with SQLite's online backup, into one
 * new file with no companion files. The source is opened read-only.
 *
 * The copy holds guest details, so the destination is created here, owner-only,
 * before SQLite writes a byte into it. An existing file or link is refused
 * rather than written through. An unfinished copy is removed.
 *
 * A write by any other connection restarts an online backup, so a busy server
 * could keep a stepwise copy from ever finishing. After the first restart the
 * rest is copied in one step, which no write can interrupt.
 */
export async function copySqliteDatabase(sourcePath: string, destinationPath: string): Promise<void> {
  if (sourcePath === ":memory:" || !existsSync(sourcePath)) {
    throw new Error(`There is no database at ${sourcePath}`);
  }
  reserveOwnerOnlyFile(destinationPath);
  try {
    await copyPages(sourcePath, destinationPath);
    settleSqliteCopy(destinationPath);
  } catch (error) {
    for (const suffix of COMPANION_SUFFIXES) rmSync(`${destinationPath}${suffix}`, { force: true });
    throw error;
  }
}

/** Exclusive create: fails on an existing file and never follows a link. */
function reserveOwnerOnlyFile(path: string): void {
  try {
    closeSync(openSync(path, "wx", OWNER_ONLY));
  } catch (error) {
    if ((error as { code?: unknown }).code === "EEXIST") {
      throw new Error(`${path} already exists, so nothing was written to it`);
    }
    throw error;
  }
}

async function copyPages(sourcePath: string, destinationPath: string): Promise<void> {
  const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
  try {
    let copied = -1;
    let restarted = false;
    await source.backup(destinationPath, {
      progress: ({ totalPages, remainingPages }) => {
        // A restart begins again from the first page, so the count stops growing.
        restarted ||= totalPages - remainingPages <= copied;
        copied = totalPages - remainingPages;
        return restarted ? ALL_REMAINING_PAGES : PAGES_PER_STEP;
      }
    });
  } finally {
    source.close();
  }
}

/**
 * Finishes a copy: turns off write-ahead logging, so the one file is the whole
 * database, then rebuilds it so it holds only current data. Text that was
 * replaced or deleted lingers in a database's unused pages, and an online
 * backup copies those pages too; the rebuild is what keeps it out of the copy.
 *
 * Only ever for a copy. The rebuild takes about as much free disk space again
 * as the copy, and nothing else may have the file open.
 */
export function settleSqliteCopy(path: string): void {
  const copy = new Database(path, { fileMustExist: true });
  try {
    copy.pragma("journal_mode = DELETE");
    copy.exec("VACUUM");
  } finally {
    copy.close();
  }
}

/**
 * Moves a stopped database's write-ahead log into its main file and removes
 * the log, losing nothing, so the one file is complete on its own. Throws
 * SQLITE_BUSY when anything else has the database open.
 */
export function foldSqliteLog(path: string): void {
  const database = new Database(path, { fileMustExist: true });
  try {
    database.pragma("journal_mode = DELETE");
  } finally {
    database.close();
  }
}

/**
 * Whether SQLite can read the file at all. Opened read-only on purpose: opening
 * an unreadable file for writing makes SQLite delete the log beside it.
 */
export function readsAsSqliteDatabase(path: string): boolean {
  try {
    const database = new Database(path, { readonly: true, fileMustExist: true });
    try {
      database.prepare("SELECT count(*) FROM sqlite_schema").get();
      return true;
    } finally {
      database.close();
    }
  } catch {
    return false;
  }
}

/**
 * Checks that a settled copy is a sound database holding OpenRegulars state,
 * and reports how many state records it has. Throws a plain reason otherwise.
 */
export function verifySqliteStateDatabase(path: string): { stateKeys: number } {
  let database: Database.Database;
  try {
    database = new Database(path, { readonly: true, fileMustExist: true });
  } catch {
    throw new Error(`${path} is not a readable database`);
  }
  try {
    const columns = stateColumns(database, path);
    if (!STATE_COLUMNS.every((column) => columns.includes(column))) {
      throw new Error(`${path} does not hold OpenRegulars data`);
    }
    const [first] = database.pragma("integrity_check") as Array<{ integrity_check: string }>;
    if (first?.integrity_check !== "ok") throw new Error(`${path} is damaged`);
    const row = database.prepare(`SELECT count(*) AS total FROM ${STATE_TABLE}`).get() as { total: number };
    return { stateKeys: row.total };
  } catch (error) {
    if (isDamage(error)) throw new Error(`${path} is damaged`);
    throw error;
  } finally {
    database.close();
  }
}

function stateColumns(database: Database.Database, path: string): string[] {
  try {
    const rows = database.prepare(`SELECT name FROM pragma_table_info('${STATE_TABLE}')`).all();
    return (rows as Array<{ name: string }>).map((row) => row.name);
  } catch (error) {
    if ((error as { code?: unknown }).code === "SQLITE_NOTADB") {
      throw new Error(`${path} is not a readable database`);
    }
    throw error;
  }
}

/** A SQLite error about the file's content. One about access, space or another user says nothing about the content. */
function isDamage(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.startsWith("SQLITE_") &&
    !/^SQLITE_(READONLY|CANTOPEN|FULL|BUSY|LOCKED|PERM|AUTH)/.test(code);
}

/**
 * Whether the file's own header says it keeps a write-ahead log. SQLite writes
 * that into the main file before it first uses a log and takes it out only
 * after the log is gone, so a file that says no has no log of its own: one
 * found beside it belongs to something else, yet SQLite would still read it.
 */
export function sqliteFileUsesLog(path: string): boolean {
  const header = readHeader(path);
  return header !== undefined && header.readUInt8(18) === WRITE_AHEAD_LOG_FORMAT;
}

function readHeader(path: string): Buffer | undefined {
  let file: number;
  try {
    file = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    const header = Buffer.alloc(HEADER_BYTES);
    if (readSync(file, header, 0, HEADER_BYTES, 0) < HEADER_BYTES) return undefined;
    return header.toString("latin1", 0, HEADER_MAGIC.length) === HEADER_MAGIC ? header : undefined;
  } finally {
    closeSync(file);
  }
}

/**
 * A cheap check that a settled copy still has every page its header promises.
 * It reads 100 bytes, so it suits listing many files; it is not a substitute
 * for verifySqliteStateDatabase.
 */
export function sqliteFileIsComplete(path: string): boolean {
  const header = readHeader(path);
  if (!header) return false;
  const pageSize = header.readUInt16BE(16) === 1 ? 65_536 : header.readUInt16BE(16);
  const pages = header.readUInt32BE(28);
  return pages > 0 && statSync(path, { throwIfNoEntry: false })?.size === pageSize * pages;
}
