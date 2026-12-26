import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lockSqliteDatabase } from "./index.js";

let directory: string;
let path: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "lip-lock-"));
  path = join(directory, "nested", "state.db");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("lockSqliteDatabase", () => {
  it("allows one holder at a time", () => {
    const release = lockSqliteDatabase(path);
    expect(() => lockSqliteDatabase(path)).toThrow(/already in use/);
    release();
    lockSqliteDatabase(path)();
  });

  it("recognizes the same database through a symbolic link", () => {
    lockSqliteDatabase(path)();
    writeFileSync(path, "");
    const alias = join(directory, "alias.db");
    symlinkSync(path, alias);
    const release = lockSqliteDatabase(path);
    expect(() => lockSqliteDatabase(alias)).toThrow(/already in use/);
    release();
  });

  it("recognizes a symbolic link made before the database exists", () => {
    const target = join(directory, "later.db");
    const alias = join(directory, "early-alias.db");
    symlinkSync(target, alias);
    const release = lockSqliteDatabase(alias);
    expect(() => lockSqliteDatabase(target)).toThrow(/already in use/);
    expect(() => lockSqliteDatabase(alias)).toThrow(/already in use/);
    release();
  });

  it("never locks in-memory databases", () => {
    const releases = [lockSqliteDatabase(":memory:"), lockSqliteDatabase(":memory:")];
    for (const release of releases) release();
  });

  it("frees the database when its holder is killed", async () => {
    lockSqliteDatabase(path)();
    const driver = createRequire(import.meta.url).resolve("better-sqlite3");
    const holder = spawn(process.execPath, ["-e", `
      const Database = require(${JSON.stringify(driver)});
      const lock = new Database(${JSON.stringify(`${path}.lock`)});
      lock.exec("BEGIN EXCLUSIVE");
      console.log("held");
      setInterval(() => lock.open, 1000);
    `], { stdio: ["ignore", "pipe", "inherit"] });
    await once(holder.stdout, "data");
    expect(() => lockSqliteDatabase(path)).toThrow(/already in use/);
    holder.kill("SIGKILL");
    await once(holder, "exit");
    lockSqliteDatabase(path)();
  });
});
