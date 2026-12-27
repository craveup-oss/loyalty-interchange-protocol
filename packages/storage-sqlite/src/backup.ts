import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import Database from "better-sqlite3";

const PAGES_PER_STEP = 2_048;
const ALL_REMAINING_PAGES = 0x7fffffff;
const HEADER_BYTES = 100;
const HEADER_MAGIC = "SQLite format 3\u0000";
const STATE_TABLE = "lip_state";
const STATE_COLUMNS = ["state_key", "value"];

/**
 * Copies a database that may be in use, with SQLite's online backup, into one
 * file with no companion files. The source is opened read-only.
 *
 * A write by any other connection restarts an online backup, so a busy server
 * could keep a stepwise copy from ever finishing. After the first restart the
 * rest is copied in one step, which no write can interrupt.
 */
export async function copySqliteDatabase(sourcePath: string, destinationPath: string): Promise<void> {
  if (sourcePath === ":memory:" || !existsSync(sourcePath)) {
    throw new Error(`There is no database at ${sourcePath}`);
  }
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
  settleSqliteCopy(destinationPath);
}

/**
 * Turns off write-ahead logging in a copy, so the one file is the whole
 * database and opening it later leaves nothing beside it.
 */
export function settleSqliteCopy(path: string): void {
  const copy = new Database(path, { fileMustExist: true });
  try {
    copy.pragma("journal_mode = DELETE");
  } finally {
    copy.close();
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
    if (isSqliteError(error)) throw new Error(`${path} is damaged`);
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

function isSqliteError(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.startsWith("SQLITE_");
}

/**
 * A cheap check that a settled copy still has every page its header promises.
 * It reads 100 bytes, so it suits listing many files; it is not a substitute
 * for verifySqliteStateDatabase.
 */
export function sqliteFileIsComplete(path: string): boolean {
  let file: number;
  try {
    file = openSync(path, "r");
  } catch {
    return false;
  }
  try {
    const header = Buffer.alloc(HEADER_BYTES);
    if (readSync(file, header, 0, HEADER_BYTES, 0) < HEADER_BYTES) return false;
    if (header.toString("latin1", 0, HEADER_MAGIC.length) !== HEADER_MAGIC) return false;
    const pageSize = header.readUInt16BE(16) === 1 ? 65_536 : header.readUInt16BE(16);
    const pages = header.readUInt32BE(28);
    return pages > 0 && fstatSync(file).size === pageSize * pages;
  } finally {
    closeSync(file);
  }
}
