import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import { backupLayout, createBackup, createDemoPlatform, type BackupLayout } from "@loyalty-interchange/server";
import { runBackupRestore, terminalFor, type Terminal } from "@loyalty-interchange/cli";

let directory: string;
let database: string;
let layout: BackupLayout;
let backupPath: string;
let lines: string[];
let asked: string[];
const output = (line: string): void => { lines.push(line); };
const printed = (): string => lines.join("\n");

function answering(answer: string, interactive = true): Terminal {
  return {
    interactive: () => interactive,
    ask: async (question) => {
      asked.push(question);
      return answer;
    }
  };
}

function write(value: string): void {
  const store = new SqliteStateStore<string>({ path: database, key: "seed" });
  store.save(value);
  store.close();
}

function read(path = database): string | null {
  const store = new SqliteStateStore<string>({ path, key: "seed" });
  try {
    return store.load();
  } finally {
    store.close();
  }
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "lip-backup-cli-restore-"));
  database = join(directory, "reference.db");
  write("at backup time");
  layout = backupLayout(database);
  backupPath = join(layout.folder, (await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) })).name);
  write("earned after the backup");
  lines = [];
  asked = [];
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("lip backup restore", () => {
  it("shows what will be replaced and lost, and restores once the owner types the word", async () => {
    const result = await runBackupRestore(backupPath, { database }, output, {}, answering(" Restore \n"));

    expect(asked).toEqual(["Type restore to go ahead: "]);
    expect(lines.slice(0, 3)).toEqual([
      `This replaces the whole database at ${layout.databasePath}`,
      `with the backup ${backupPath}, made 2026-12-25 03:00.`,
      "Anything earned or redeemed after this backup was made will be gone."
    ]);
    expect(read()).toBe("at backup time");
    expect(lines).toContain("Restored. The database now holds what it held on 2026-12-25 03:00.");
    expect(printed()).toContain(`The database as it was just before is kept at ${(result.previous as { path: string }).path}`);
    expect(printed()).toMatch(/Guests erased after this backup was made are back.*Erase them again/s);
  });

  it("changes nothing when the owner types anything else", async () => {
    for (const answer of ["", "yes", "restore it"]) {
      await expect(runBackupRestore(backupPath, { database }, output, {}, answering(answer)))
        .rejects.toThrow("Nothing was changed.");
    }
    expect(read()).toBe("earned after the backup");
    expect(printed()).not.toMatch(/Restored/);
  });

  it("changes nothing when the question is closed without an answer", async () => {
    const closed = { interactive: () => true, ask: async () => { throw new Error("Aborted with Ctrl+D"); } };
    await expect(runBackupRestore(backupPath, { database }, output, {}, closed))
      .rejects.toThrow("No answer was given. Nothing was changed.");
    expect(read()).toBe("earned after the backup");
  });

  it("does not ask when told yes on the command line", async () => {
    await runBackupRestore(backupPath, { database, yes: true }, output, {}, answering("no", false));
    expect(asked).toEqual([]);
    expect(read()).toBe("at backup time");
    expect(printed()).toMatch(/Anything earned or redeemed after this backup was made will be gone/);
  });

  it("refuses without a terminal unless told yes", async () => {
    await expect(runBackupRestore(backupPath, { database }, output, {}, answering("restore", false)))
      .rejects.toThrow(/no terminal to confirm.*--yes/s);
    expect(asked).toEqual([]);
    expect(read()).toBe("earned after the backup");
  });

  it("says when the backup was last changed if its name does not give a time", async () => {
    const renamed = join(directory, "off-site-copy.db");
    copyFileSync(backupPath, renamed);
    const changed = new Date(2026, 11, 20, 14, 30, 0);
    utimesSync(renamed, changed, changed);

    await runBackupRestore(renamed, { database }, output, {}, answering("restore"));
    expect(lines[1]).toBe(`with the backup ${renamed}, last changed 2026-12-20 14:30.`);
    expect(lines).toContain("Restored. The database now holds what it held when that backup was made.");
  });

  it("refuses a path with no database before asking, unless told it is a new one", async () => {
    const fresh = join(directory, "elsewhere", "reference.db");
    await expect(runBackupRestore(backupPath, { database: fresh }, output, {}, answering("restore")))
      .rejects.toThrow(/There is no database at .*--new-database/s);
    expect(asked).toEqual([]);
    expect(existsSync(join(directory, "elsewhere"))).toBe(false);

    mkdirSync(join(directory, "elsewhere"));
    await runBackupRestore(backupPath, { database: fresh, newDatabase: true }, output, {}, answering("restore"));
    expect(read(fresh)).toBe("at backup time");
    expect(printed()).toContain("There was no database here before.");
  });

  it("says where files left beside a missing database were kept", async () => {
    const fresh = join(directory, "moved.db");
    writeFileSync(`${fresh}-wal`, "what an earlier database left");
    const result = await runBackupRestore(backupPath, { database: fresh, newDatabase: true, yes: true }, output, {});
    expect(result.stale_files).toHaveLength(1);
    expect(printed()).toContain(`left beside it were kept as ${result.stale_files[0]}`);
    expect(printed()).toMatch(/Delete them once you are sure you no longer need them/);
  });

  it("refuses while the server is running, before it asks anything", async () => {
    write("at backup time");
    const platform = await createDemoPlatform({ databasePath: database, seed: false });
    try {
      await expect(runBackupRestore(backupPath, { database }, output, {}, answering("restore")))
        .rejects.toThrow(/Stop the server, then restore\.$/);
    } finally {
      await platform.close();
    }
    expect(asked).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("says where an unreadable previous database was kept", async () => {
    writeFileSync(database, "overwritten with something that is not a database at all");
    const result = await runBackupRestore(backupPath, { database, yes: true }, output, {}, answering(""));
    expect(printed()).toContain(
      `The previous database could not be copied safely, so it was kept as ${(result.previous as { path: string }).path}`
    );
    expect(printed()).toMatch(/Delete it once you are sure you no longer need it/);
  });
});

describe("the terminal a restore asks", () => {
  it("is interactive only when both ends are a terminal", () => {
    const piped = new PassThrough();
    expect(terminalFor(piped, piped).interactive()).toBe(false);
    const screen = Object.assign(new PassThrough(), { isTTY: true });
    expect(terminalFor(screen, piped).interactive()).toBe(false);
    expect(terminalFor(screen, screen).interactive()).toBe(true);
  });

  it("reads one typed line", async () => {
    const keyboard = new PassThrough();
    const screen = new PassThrough();
    const answer = terminalFor(keyboard, screen).ask("Type restore to go ahead: ");
    keyboard.write("restore\n");
    expect(await answer).toBe("restore");
    expect(screen.read()?.toString()).toContain("Type restore to go ahead: ");
  });
});
