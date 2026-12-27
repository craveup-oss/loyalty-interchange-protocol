import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import { createBackup } from "./create.js";
import { BackupError } from "./errors.js";
import { backupLayout } from "./names.js";
import { restoreBackup } from "./restore.js";

const failure = vi.hoisted(() => ({ next: undefined as (Error & { code?: string }) | undefined }));
vi.mock("@loyalty-interchange/storage-sqlite", async (original) => {
  const real = await original<typeof import("@loyalty-interchange/storage-sqlite")>();
  return {
    ...real,
    copySqliteDatabase: async (source: string, destination: string) => {
      if (failure.next) throw failure.next;
      await real.copySqliteDatabase(source, destination);
    }
  };
});

let directory: string;
let databasePath: string;
let backupPath: string;

function read(): string | null {
  const store = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
  try {
    return store.load();
  } finally {
    store.close();
  }
}

beforeEach(async () => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "lip-restore-reasons-")));
  databasePath = join(directory, "reference.db");
  const store = new SqliteStateStore<string>({ path: databasePath, key: "seed" });
  store.save("current");
  store.close();
  const layout = backupLayout(databasePath);
  backupPath = join(layout.folder, (await createBackup(layout, { now: new Date(2026, 11, 25, 3, 0, 0) })).name);
});
afterEach(() => {
  failure.next = undefined;
  rmSync(directory, { recursive: true, force: true });
});

async function refusal(code: string, message: string): Promise<BackupError> {
  failure.next = Object.assign(new Error(message), { code });
  const error = await restoreBackup({ databasePath, backupPath }).then(() => undefined, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(BackupError);
  expect(read()).toBe("current");
  expect(readdirSync(directory).sort()).toEqual(["backups", "reference.db"]);
  return error as BackupError;
}

describe("a restore that cannot copy the backup in says why", () => {
  it("the disk is full", async () => {
    for (const code of ["SQLITE_FULL", "ENOSPC"]) {
      const error = await refusal(code, "database or disk is full");
      expect(error.message).toBe("The disk is full, so the backup could not be copied in. Nothing was changed.");
      expect(error.detail).toBe("database or disk is full");
    }
  });

  it("the database's folder may not be written to", async () => {
    const error = await refusal("EACCES", "EACCES: permission denied, open");
    expect(error.message).toBe(
      `OpenRegulars is not allowed to write to ${directory}. Check who owns that folder and try again. Nothing was changed.`
    );
    expect(error.detail).toBe("EACCES: permission denied, open");
  });

  it("the backup has an unfinished change beside it", async () => {
    const error = await refusal("SQLITE_READONLY_ROLLBACK", "attempt to write a readonly database");
    expect(error.message).toMatch(/has an unfinished change beside it.*cannot be read as it is\. Nothing was changed\.$/);
  });

  it("the backup's own folder is closed", async () => {
    const error = await refusal("SQLITE_READONLY_DIRECTORY", "attempt to write a readonly database");
    expect(error.message).toMatch(/could not be opened where it is.*folder you can write to.*Nothing was changed\.$/);
    expect(error.detail).toBe("attempt to write a readonly database");
  });

  it("the backup did not pass its check", async () => {
    const error = await refusal("SQLITE_CORRUPT", "database disk image is malformed");
    expect(error.message).toMatch(/did not pass its check, so it was not restored\. Nothing was changed\.$/);
  });
});
