import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import { createBackup } from "./create.js";
import { backupLayout, type BackupLayout } from "./names.js";
import { describeRestore, restoreBackup, type RestoreInput } from "./restore.js";
import { restoreRun, type RestoreStep } from "./restore-steps.js";

const STEPS: RestoreStep[] = ["stage", "claim", "keep", "swap"];

/**
 * Runs the restore up to and including one step and then stops dead, cleaning
 * up nothing, as a kill at that moment would. A kill frees the claim, so this does too.
 */
async function restoreBackupUntil(input: RestoreInput & { now: Date }, lastStep: RestoreStep): Promise<void> {
  const run = restoreRun(describeRestore(input), input.now);
  try {
    for (const [step, perform] of run.steps) {
      await perform();
      if (step === lastStep) return;
    }
  } finally {
    run.release();
  }
}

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
    if (step === "stage" || step === "claim") {
      expect(aside).toBeUndefined();
      expect(readFileSync(`${databasePath}-wal`, "utf8")).toBe("its log");
    } else {
      expect(readFileSync(join(directory, aside!), "utf8")).toMatch(/^overwritten with rubbish/);
      expect(readFileSync(join(directory, `${aside!}-wal`), "utf8")).toBe("its log");
    }
    if (step === "swap") expect(read()).toBe("in the backup");
  });

  it.each(STEPS)("never lets a log left without its database be read, after %s", async (step) => {
    const writer = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
    writer.save("later, only in the log");
    const log = readFileSync(`${databasePath}-wal`);
    copyFileSync(`${databasePath}-wal`, join(directory, "wal.saved"));
    writer.close();
    rmSync(databasePath);
    copyFileSync(join(directory, "wal.saved"), `${databasePath}-wal`);
    rmSync(join(directory, "wal.saved"));

    await restoreBackupUntil({ databasePath, backupPath, now, allowNewDatabase: true }, step);

    const main = statSync(databasePath, { throwIfNoEntry: false });
    if (step === "stage") expect(main).toBeUndefined();
    if (step === "claim" || step === "keep") expect(main?.size).toBe(0);
    if (step === "stage" || step === "claim") {
      expect(readFileSync(`${databasePath}-wal`).equals(log)).toBe(true);
    } else {
      expect(readdirSync(directory).filter((name) => name.startsWith("reference.db-"))).toEqual([]);
      const aside = readdirSync(directory).find((name) => /\.replaced-.*-wal$/.test(name));
      expect(readFileSync(join(directory, aside!)).equals(log)).toBe(true);
    }
    if (step === "swap") expect(read()).toBe("in the backup");
  });

  it("leaves only an owner-only staged copy when killed while staging onto a new path", async () => {
    const fresh = join(directory, "fresh.db");
    await restoreBackupUntil({ databasePath: fresh, backupPath, now, allowNewDatabase: true }, "stage");
    const left = readdirSync(directory).filter((name) => name.includes("fresh"));
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(/^\.fresh\.db\.restore-.*\.partial$/);
    expect(statSync(join(directory, left[0]!)).mode & 0o777).toBe(0o600);
  });

  it("gives back a new path as it was when it fails after the claim, except for the lock file", async () => {
    const fresh = join(directory, "fresh.db");
    const touched = join(directory, "touched.db");
    writeFileSync(touched, "");
    for (const path of [fresh, touched]) {
      const run = restoreRun(describeRestore({ databasePath: path, backupPath, allowNewDatabase: true }), now);
      for (const [step, perform] of run.steps) {
        await perform();
        if (step === "claim") break;
      }
      run.abandon();
      run.release();
    }
    expect(readdirSync(directory).filter((name) => /fresh|touched/.test(name)).sort())
      .toEqual(["fresh.db.lock", "touched.db", "touched.db.lock"]);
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
