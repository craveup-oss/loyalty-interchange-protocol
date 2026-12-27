import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SecretBox,
  SecretStorageUnavailableError,
  SecretUnreadableError,
  resolveSecretKey,
  type SealedSecret
} from "@loyalty-interchange/server";

const MASTER = "example-master-key-for-unit-tests-0001";
const OTHER_MASTER = "example-master-key-for-unit-tests-0002";
const PLAINTEXT = "example-connection-password-9876";

function boxFor(master: string, scope = "tenant-a"): SecretBox {
  return new SecretBox({ source: { kind: "environment", key: master }, scope });
}

describe("secret box", () => {
  it("round-trips a secret without storing its text", () => {
    const box = boxFor(MASTER);
    const sealed = box.seal("email.api_key", PLAINTEXT);

    expect(JSON.stringify(sealed)).not.toContain(PLAINTEXT);
    expect(sealed.v).toBe(1);
    expect(box.open("email.api_key", sealed)).toBe(PLAINTEXT);
  });

  it("uses a fresh nonce for every value", () => {
    const box = boxFor(MASTER);
    const first = box.seal("email.api_key", PLAINTEXT);
    const second = box.seal("email.api_key", PLAINTEXT);

    expect(first.nonce).not.toBe(second.nonce);
    expect(first.data).not.toBe(second.data);
  });

  it("keeps each purpose and each scope under its own key", () => {
    const box = boxFor(MASTER);
    const sealed = box.seal("email.api_key", PLAINTEXT);

    expect(() => box.open("ai.api_key", sealed)).toThrowError(SecretUnreadableError);
    expect(() => boxFor(MASTER, "tenant-b").open("email.api_key", sealed))
      .toThrowError(SecretUnreadableError);
  });

  it("reports a wrong key, a changed value, and a damaged record as unreadable", () => {
    const sealed = boxFor(MASTER).seal("email.api_key", PLAINTEXT);
    const box = boxFor(MASTER);
    const flipped = Buffer.from(sealed.data, "base64");
    flipped[0] = flipped[0]! ^ 1;
    const damaged: unknown[] = [
      { ...sealed, data: flipped.toString("base64") },
      { ...sealed, tag: Buffer.alloc(16).toString("base64") },
      { ...sealed, nonce: "AAAA" },
      { ...sealed, v: 2 },
      { nonce: sealed.nonce },
      null,
      "not-a-record"
    ];

    expect(() => boxFor(OTHER_MASTER).open("email.api_key", sealed))
      .toThrowError(SecretUnreadableError);
    for (const record of damaged) {
      expect(() => box.open("email.api_key", record as SealedSecret))
        .toThrowError(SecretUnreadableError);
    }
  });

  it("says clearly that nothing can be saved when there is no key", () => {
    const box = new SecretBox({
      source: resolveSecretKey({ env: {}, driver: "postgres" }),
      scope: "tenant-a"
    });
    const sealed = boxFor(MASTER).seal("email.api_key", PLAINTEXT);

    expect(box.storage()).toEqual({
      available: false,
      source: "missing",
      message: expect.stringContaining("LIP_SECRET_KEY")
    });
    expect(() => box.seal("email.api_key", PLAINTEXT)).toThrowError(SecretStorageUnavailableError);
    expect(() => box.seal("email.api_key", PLAINTEXT)).toThrowError(/LIP_SECRET_KEY/);
    expect(() => box.open("email.api_key", sealed)).toThrowError(SecretUnreadableError);
  });
});

describe("secret key resolution", () => {
  it("prefers the environment key for every database", () => {
    for (const driver of ["sqlite", "postgres"] as const) {
      expect(resolveSecretKey({
        env: { LIP_SECRET_KEY: MASTER },
        driver,
        databasePath: "/data/reference.db"
      })).toEqual({ kind: "environment", key: MASTER });
    }
  });

  it("refuses an environment key that is too short to be a key", () => {
    expect(() => resolveSecretKey({ env: { LIP_SECRET_KEY: "too-short" }, driver: "sqlite" }))
      .toThrowError(/LIP_SECRET_KEY must contain at least 32 characters/);
  });

  it("keeps a key file next to a SQLite database", () => {
    expect(resolveSecretKey({ env: {}, driver: "sqlite", databasePath: "/data/reference.db" }))
      .toEqual({ kind: "key_file", path: "/data/reference.db.secret-key" });
  });

  it("treats a blank environment key as not set", () => {
    expect(resolveSecretKey({ env: { LIP_SECRET_KEY: "   " }, driver: "sqlite", databasePath: "/data/reference.db" }))
      .toEqual({ kind: "key_file", path: "/data/reference.db.secret-key" });
  });

  it("uses a throwaway key for an in-memory database", () => {
    const first = resolveSecretKey({ env: {}, driver: "sqlite", databasePath: ":memory:" });
    const second = resolveSecretKey({ env: {}, driver: "sqlite" });

    expect(first.kind).toBe("memory");
    expect(second.kind).toBe("memory");
    expect(first).not.toEqual(second);
  });

  it("requires the environment key on Postgres", () => {
    expect(resolveSecretKey({ env: { LIP_SECRET_KEY: "" }, driver: "postgres" })).toEqual({
      kind: "missing",
      message: expect.stringContaining("LIP_SECRET_KEY")
    });
  });
});

describe("secret key file", () => {
  const cleanups: Array<() => void> = [];
  const keyPath = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "lip-secret-key-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "reference.db.secret-key");
  };
  const fileBox = (path: string): SecretBox =>
    new SecretBox({ source: { kind: "key_file", path }, scope: "sqlite" });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("is created on the first saved secret, readable only by its owner", () => {
    const path = keyPath();
    const box = fileBox(path);

    expect(box.storage()).toEqual({ available: true, source: "key_file" });
    expect(existsSync(path)).toBe(false);
    const sealed = box.seal("email.api_key", PLAINTEXT);

    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).not.toContain(PLAINTEXT);
    expect(fileBox(path).open("email.api_key", sealed)).toBe(PLAINTEXT);
  });

  it("treats a lost key file as unreadable and does not invent a new one to read with", () => {
    const path = keyPath();
    const sealed = fileBox(path).seal("email.api_key", PLAINTEXT);
    rmSync(path);
    const box = fileBox(path);

    expect(() => box.open("email.api_key", sealed)).toThrowError(SecretUnreadableError);
    expect(existsSync(path)).toBe(false);

    const replacement = box.seal("email.api_key", PLAINTEXT);
    expect(box.open("email.api_key", replacement)).toBe(PLAINTEXT);
    expect(() => box.open("email.api_key", sealed)).toThrowError(SecretUnreadableError);
  });

  it("tightens a key file that other accounts could read", () => {
    const path = keyPath();
    const sealed = fileBox(path).seal("email.api_key", PLAINTEXT);
    chmodSync(path, 0o644);

    expect(fileBox(path).open("email.api_key", sealed)).toBe(PLAINTEXT);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("refuses to save with a damaged key file instead of replacing it", () => {
    const path = keyPath();
    writeFileSync(path, "short\n", { mode: 0o600 });
    const box = fileBox(path);

    expect(() => box.seal("email.api_key", PLAINTEXT)).toThrowError(SecretStorageUnavailableError);
    expect(readFileSync(path, "utf8")).toBe("short\n");
  });

  it("says what will work when the key file is there but cannot be read", () => {
    const path = keyPath();
    const sealed = fileBox(path).seal("email.api_key", PLAINTEXT);
    rmSync(path);
    mkdirSync(path);
    const box = fileBox(path);

    const status = box.storage();
    expect(status).toMatchObject({ available: false, source: "key_file" });
    expect(status.message).toContain(path);
    expect(status.message).toContain("Restore the file or the server's permission to read it");
    expect(status.message).toContain("LIP_SECRET_KEY");
    expect(() => box.seal("email.api_key", PLAINTEXT)).toThrowError(status.message);
    expect(() => box.open("email.api_key", sealed)).toThrowError(SecretUnreadableError);
  });

  it("says what will work when the key file is damaged", () => {
    const path = keyPath();
    writeFileSync(path, "short\n", { mode: 0o600 });

    const status = fileBox(path).storage();
    expect(status.available).toBe(false);
    expect(status.message).toContain("Restore it from a backup");
    expect(status.message).toContain("LIP_SECRET_KEY");
  });

  it("explains when the key file cannot be created", () => {
    const path = join(keyPath(), "missing-directory", "reference.db.secret-key");

    expect(() => fileBox(path).seal("email.api_key", PLAINTEXT))
      .toThrowError(SecretStorageUnavailableError);
  });
});
