import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import { createBackup } from "./create.js";
import { backupLayout, type BackupLayout } from "./names.js";
import { restoreBackup, restoreBackupUntil, type RestoreStep } from "./restore.js";

const STEPS: RestoreStep[] = ["stage", "settle", "keep", "swap"];
const now = new Date(2026, 11, 26, 10, 0, 0);
let directory: string;
let databasePath: string;
let layout: BackupLayout;
let backupPath: string;

function write(value: string): void {
  const store = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
  store.save(value);
  store.close();
}

/** What a server started now would find. */
function read(): string | null {
  const store = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
  try {
    return store.load();
  } finally {
    store.close();
  }
}

const staged = (): string[] => readdirSync(directory).filter((name) => name.includes(".restore-"));

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "lip-restore-steps-"));
  databasePath = join(directory, "reference.db");
  write("in the backup");
  layout = backupLayout(databasePath);
  backupPath = join(layout.folder, (await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) })).name);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("a restore killed after any step", () => {
  /** The live database as a crash leaves it: an older main file, the newest write only in its log. */
  function crashTheDatabase(): void {
    write("older, in the main file");
    const writer = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
    writer.save("newest, only in the log");
    copyFileSync(databasePath, join(directory, "main.saved"));
    copyFileSync(`${databasePath}-wal`, join(directory, "wal.saved"));
    writer.close();
    copyFileSync(join(directory, "main.saved"), databasePath);
    copyFileSync(join(directory, "wal.saved"), `${databasePath}-wal`);
    for (const saved of ["main.saved", "wal.saved"]) rmSync(join(directory, saved));
  }

  it.each(STEPS)("leaves the old database whole, or the new one, after %s", async (step) => {
    crashTheDatabase();
    await restoreBackupUntil({ databasePath, backupPath, now }, step);

    for (const name of staged()) expect(statSync(join(directory, name)).mode & 0o777, name).toBe(0o600);
    expect(read()).toBe(step === "swap" ? "in the backup" : "newest, only in the log");
  });

  it.each(STEPS)("never leaves the path empty when the old database is unreadable, after %s", async (step) => {
    writeFileSync(databasePath, "overwritten with rubbish that is not a database at all");
    writeFileSync(`${databasePath}-wal`, "its log");
    await restoreBackupUntil({ databasePath, backupPath, now }, step);

    for (const name of staged()) expect(statSync(join(directory, name)).mode & 0o777, name).toBe(0o600);
    expect(statSync(databasePath).isFile()).toBe(true);
    const aside = readdirSync(directory).find((name) => /\.replaced-[^-]+-\d{2}-\d{2}-\d{6}[+-]\d{4}$/.test(name));
    if (step === "stage" || step === "settle") {
      expect(aside).toBeUndefined();
      expect(readFileSync(`${databasePath}-wal`, "utf8")).toBe("its log");
    } else {
      expect(readFileSync(join(directory, aside!), "utf8")).toMatch(/^overwritten with rubbish/);
      expect(readFileSync(join(directory, `${aside!}-wal`), "utf8")).toBe("its log");
    }
    if (step === "swap") expect(read()).toBe("in the backup");
  });

  it.each(STEPS)("is finished cleanly by running the restore again, after %s", async (step) => {
    crashTheDatabase();
    await restoreBackupUntil({ databasePath, backupPath, now }, step);
    await restoreBackup({ databasePath, backupPath, now });

    expect(staged()).toEqual([]);
    expect(read()).toBe("in the backup");
    expect(readdirSync(directory).filter((name) => name.startsWith("reference.db-"))).toEqual([]);
  });
});
