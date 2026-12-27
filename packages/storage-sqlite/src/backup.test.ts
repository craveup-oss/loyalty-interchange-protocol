import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SqliteStateStore,
  copySqliteDatabase,
  foldSqliteLog,
  readsAsSqliteDatabase,
  settleSqliteCopy,
  sqliteFileIsComplete,
  sqliteFileUsesLog,
  verifySqliteStateDatabase
} from "./index.js";

let directory: string;
let source: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "lip-sqlite-backup-"));
  source = join(directory, "state.db");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function filled(path: string, rows: number, bytesPerRow = 50_000): SqliteStateStore<string>[] {
  return Array.from({ length: rows }, (_, index) => {
    const store = new SqliteStateStore<string>({ path, key: `key-${index}` });
    store.save(String(index).padEnd(bytesPerRow, "x"));
    return store;
  });
}

describe("copySqliteDatabase", () => {
  it("copies a database into one self-contained file", async () => {
    const stores = filled(source, 3);
    const copy = join(directory, "copy.db");
    await copySqliteDatabase(source, copy);
    for (const store of stores) store.close();

    expect(verifySqliteStateDatabase(copy)).toEqual({ stateKeys: 3 });
    expect(sqliteFileIsComplete(copy)).toBe(true);
    expect(readdirSync(directory).filter((name) => name.startsWith("copy.db"))).toEqual(["copy.db"]);
    const restored = new SqliteStateStore<string>({ path: copy, key: "key-2" });
    expect(restored.load()?.startsWith("2xxx")).toBe(true);
    restored.close();
  });

  it("does not carry replaced text into the copy", async () => {
    const marker = `ERASED-GUEST-${"z".repeat(30_000)}`;
    const store = new SqliteStateStore<string>({ path: source, key: "guest" });
    store.save(marker);
    store.save("erased");
    const copy = join(directory, "copy.db");
    await copySqliteDatabase(source, copy);
    store.close();

    expect(readFileSync(source).includes("ERASED-GUEST-zzzz")).toBe(true);
    expect(readFileSync(copy).includes("ERASED-GUEST-zzzz")).toBe(false);
    expect(readdirSync(directory).sort()).toEqual(["copy.db", "state.db"]);
  });

  it("creates the copy readable by its owner only", async () => {
    for (const store of filled(source, 2)) store.close();
    const copy = join(directory, "copy.db");
    const previous = process.umask(0o000);
    try {
      await copySqliteDatabase(source, copy);
    } finally {
      process.umask(previous);
    }
    expect(statSync(copy).mode & 0o777).toBe(0o600);
  });

  it("refuses a destination that already exists or is a link, and leaves it alone", async () => {
    for (const store of filled(source, 2)) store.close();
    const existing = join(directory, "existing.db");
    writeFileSync(existing, "someone else's file");
    await expect(copySqliteDatabase(source, existing)).rejects.toThrow(/already exists/);
    expect(readFileSync(existing, "utf8")).toBe("someone else's file");

    const target = join(directory, "elsewhere.db");
    const link = join(directory, "link.db");
    symlinkSync(target, link);
    await expect(copySqliteDatabase(source, link)).rejects.toThrow(/already exists/);
    expect(readdirSync(directory)).not.toContain("elsewhere.db");
  });

  it("removes its unfinished copy when the copy fails", async () => {
    writeFileSync(source, "not a database, so the copy cannot be read from it");
    const copy = join(directory, "copy.db");
    await expect(copySqliteDatabase(source, copy)).rejects.toThrow();
    expect(readdirSync(directory)).toEqual(["state.db"]);
  });

  it("finishes while another connection keeps writing", async () => {
    const stores = filled(source, 300, 100_000);
    const writer = stores[0]!;
    let writes = 0;
    const timer = setInterval(() => { writer.save(`during-${++writes}`); }, 0);
    const copy = join(directory, "copy.db");
    try {
      await copySqliteDatabase(source, copy);
    } finally {
      clearInterval(timer);
      for (const store of stores) store.close();
    }
    expect(writes).toBeGreaterThan(0);
    expect(verifySqliteStateDatabase(copy)).toEqual({ stateKeys: 300 });
  });

  it("refuses a database that does not exist, and never creates it", async () => {
    const missing = join(directory, "missing.db");
    await expect(copySqliteDatabase(missing, join(directory, "copy.db"))).rejects.toThrow(/no database at/);
    await expect(copySqliteDatabase(":memory:", join(directory, "copy.db"))).rejects.toThrow(/no database/);
    expect(readdirSync(directory)).toEqual([]);
  });
});

describe("foldSqliteLog", () => {
  it("moves the write-ahead log into the database file and removes it", () => {
    const writer = new SqliteStateStore<string>({ path: source, key: "seed" });
    writer.save("still in the log");
    const crashed = join(directory, "crashed.db");
    writeFileSync(crashed, readFileSync(source));
    writeFileSync(`${crashed}-wal`, readFileSync(`${source}-wal`));
    writer.close();

    foldSqliteLog(crashed);

    expect(readdirSync(directory).filter((name) => name.startsWith("crashed"))).toEqual(["crashed.db"]);
    const reopened = new SqliteStateStore<string>({ path: crashed, key: "seed" });
    expect(reopened.load()).toBe("still in the log");
    reopened.close();
  });

  it("refuses while anything else has the database open", () => {
    const holder = new SqliteStateStore<string>({ path: source, key: "seed" });
    holder.save("held");
    expect(() => foldSqliteLog(source)).toThrow(expect.objectContaining({ code: "SQLITE_BUSY" }));
    holder.close();
    expect(() => foldSqliteLog(join(directory, "absent.db"))).toThrow();
    expect(readdirSync(directory)).toEqual(["state.db"]);
  });
});

describe("readsAsSqliteDatabase", () => {
  it("tells a database from rubbish without touching the log beside it", () => {
    new SqliteStateStore<string>({ path: source, key: "seed" }).close();
    expect(readsAsSqliteDatabase(source)).toBe(true);

    const rubbish = join(directory, "rubbish.db");
    writeFileSync(rubbish, "a database file that has been overwritten with rubbish");
    writeFileSync(`${rubbish}-wal`, "its log");
    expect(readsAsSqliteDatabase(rubbish)).toBe(false);
    expect(readFileSync(`${rubbish}-wal`, "utf8")).toBe("its log");
    expect(readsAsSqliteDatabase(join(directory, "absent.db"))).toBe(false);
  });
});

describe("verifySqliteStateDatabase", () => {
  it("rejects a file that is not a database", () => {
    const path = join(directory, "notes.db");
    writeFileSync(path, "this is a text file, not a database of any kind");
    expect(() => verifySqliteStateDatabase(path)).toThrow(/not a readable database/);
    expect(() => verifySqliteStateDatabase(join(directory, "absent.db"))).toThrow(/not a readable database/);
  });

  it("rejects a damaged database", async () => {
    for (const store of filled(source, 20)) store.close();
    const copy = join(directory, "copy.db");
    await copySqliteDatabase(source, copy);
    const bytes = readFileSync(copy);
    bytes.fill(0x41, 5_000, 12_000);
    writeFileSync(copy, bytes);
    expect(() => verifySqliteStateDatabase(copy)).toThrow(/damaged/);
  });

  it("rejects a sound database without the OpenRegulars state table", () => {
    const empty = join(directory, "empty.db");
    writeFileSync(empty, "");
    expect(() => verifySqliteStateDatabase(empty)).toThrow(/does not hold OpenRegulars data/);

    const unused = join(directory, "unused.db");
    new SqliteStateStore<string>({ path: unused, key: "only" }).close();
    settleSqliteCopy(unused);
    expect(verifySqliteStateDatabase(unused)).toEqual({ stateKeys: 0 });
  });

  it("rejects a table that has the name but not the columns", () => {
    const lookalike = join(directory, "lookalike.db");
    const database = new Database(lookalike);
    database.exec("CREATE TABLE lip_state (state_key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    database.prepare("INSERT INTO lip_state VALUES (?, ?)").run("seed", JSON.stringify("x"));
    database.close();
    expect(() => verifySqliteStateDatabase(lookalike)).toThrow(/does not hold OpenRegulars data/);
  });
});

describe("sqliteFileUsesLog", () => {
  it("tells a live database, which keeps a write-ahead log, from a finished copy, which keeps none", async () => {
    const store = new SqliteStateStore<string>({ path: source, key: "seed" });
    store.save("x");
    const copy = join(directory, "copy.db");
    await copySqliteDatabase(source, copy);
    store.close();

    expect(sqliteFileUsesLog(source)).toBe(true);
    expect(sqliteFileUsesLog(copy)).toBe(false);
    expect(sqliteFileUsesLog(join(directory, "absent.db"))).toBe(false);
  });
});

describe("sqliteFileIsComplete", () => {
  it("notices a file that lost its end", async () => {
    for (const store of filled(source, 5)) store.close();
    const copy = join(directory, "copy.db");
    await copySqliteDatabase(source, copy);
    expect(sqliteFileIsComplete(copy)).toBe(true);
    truncateSync(copy, statSync(copy).size - 4_096);
    expect(sqliteFileIsComplete(copy)).toBe(false);
    truncateSync(copy, 10);
    expect(sqliteFileIsComplete(copy)).toBe(false);
    expect(sqliteFileIsComplete(join(directory, "absent.db"))).toBe(false);
  });
});
