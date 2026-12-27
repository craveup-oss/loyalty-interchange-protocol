import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes
} from "node:crypto";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";

export const SECRET_KEY_ENV = "LIP_SECRET_KEY";
const MIN_KEY_CHARACTERS = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const OWNER_ONLY = 0o600;

/** Where the master key comes from. Resolving a source reads and writes nothing. */
export type SecretKeySource =
  | { kind: "environment"; key: string }
  | { kind: "key_file"; path: string }
  | { kind: "memory"; key: string }
  | { kind: "missing"; message: string };

export interface SecretStorageStatus {
  available: boolean;
  source: SecretKeySource["kind"];
  /** Plain words for the owner when nothing can be saved. */
  message?: string;
}

export interface SealedSecret {
  v: 1;
  nonce: string;
  data: string;
  tag: string;
}

/** The stored value cannot be read with the current key: ask for it again. */
export class SecretUnreadableError extends Error {
  public constructor() {
    super("The saved value cannot be read with the current secret key. Enter it again.");
    this.name = "SecretUnreadableError";
  }
}

/** No usable master key, so nothing can be saved. The message is for the owner. */
export class SecretStorageUnavailableError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "SecretStorageUnavailableError";
  }
}

const MISSING_KEY_MESSAGE =
  `Passwords and keys cannot be saved yet. Ask whoever installed OpenRegulars to set ${SECRET_KEY_ENV} on the server (at least ${MIN_KEY_CHARACTERS} random characters), then restart it.`;

/**
 * Picks the master key source: the environment key when set; otherwise a key
 * file beside a SQLite database, a throwaway key for an in-memory database,
 * and nothing for Postgres, where several servers must share one key.
 */
export function resolveSecretKey(options: {
  env: Record<string, string | undefined>;
  driver: "sqlite" | "postgres";
  databasePath?: string;
}): SecretKeySource {
  const configured = options.env[SECRET_KEY_ENV]?.trim();
  if (configured) {
    if (configured.length < MIN_KEY_CHARACTERS) {
      throw new Error(`${SECRET_KEY_ENV} must contain at least ${MIN_KEY_CHARACTERS} characters`);
    }
    return { kind: "environment", key: configured };
  }
  if (options.driver === "postgres") return { kind: "missing", message: MISSING_KEY_MESSAGE };
  if (!options.databasePath || options.databasePath === ":memory:") {
    return { kind: "memory", key: randomBytes(32).toString("base64") };
  }
  return { kind: "key_file", path: `${options.databasePath}.secret-key` };
}

function isSealedSecret(value: unknown): value is SealedSecret {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record["v"] === 1 &&
    typeof record["nonce"] === "string" &&
    typeof record["data"] === "string" &&
    typeof record["tag"] === "string";
}

/**
 * Encrypts small secrets with AES-256-GCM. Every purpose (and every scope,
 * such as a tenant) gets its own key derived from the master key, so a value
 * copied to another field or another tenant does not decrypt.
 */
export class SecretBox {
  private readonly source: SecretKeySource;
  private readonly salt: Buffer;
  private fileKey: string | undefined;

  public constructor(options: { source: SecretKeySource; scope: string }) {
    this.source = options.source;
    this.salt = Buffer.from(`openregulars/secrets/v1/${options.scope}`, "utf8");
  }

  /** A key file that is not there yet counts as available: the first saved secret creates it. */
  public storage(): SecretStorageStatus {
    if (this.source.kind === "missing") {
      return { available: false, source: "missing", message: this.source.message };
    }
    try {
      if (this.source.kind === "key_file") this.fileKey ??= readKeyFile(this.source.path);
    } catch (error) {
      if (!(error instanceof SecretStorageUnavailableError)) throw error;
      return { available: false, source: "key_file", message: error.message };
    }
    return { available: true, source: this.source.kind };
  }

  public seal(purpose: string, plaintext: string): SealedSecret {
    const key = this.derive(purpose, this.masterKey(true));
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(purpose, "utf8"));
    const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return {
      v: 1,
      nonce: nonce.toString("base64"),
      data: data.toString("base64"),
      tag: cipher.getAuthTag().toString("base64")
    };
  }

  public open(purpose: string, sealed: SealedSecret): string {
    if (!isSealedSecret(sealed)) throw new SecretUnreadableError();
    const nonce = Buffer.from(sealed.nonce, "base64");
    const tag = Buffer.from(sealed.tag, "base64");
    if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) throw new SecretUnreadableError();
    let master: string;
    try {
      master = this.masterKey(false);
    } catch {
      throw new SecretUnreadableError();
    }
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.derive(purpose, master), nonce);
      decipher.setAAD(Buffer.from(purpose, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([
        decipher.update(Buffer.from(sealed.data, "base64")),
        decipher.final()
      ]).toString("utf8");
    } catch {
      throw new SecretUnreadableError();
    }
  }

  private derive(purpose: string, master: string): Buffer {
    return Buffer.from(
      hkdfSync("sha256", Buffer.from(master, "utf8"), this.salt, Buffer.from(purpose, "utf8"), 32)
    );
  }

  private masterKey(create: boolean): string {
    if (this.source.kind === "missing") {
      throw new SecretStorageUnavailableError(this.source.message);
    }
    if (this.source.kind !== "key_file") return this.source.key;
    this.fileKey ??= readKeyFile(this.source.path) ?? (create ? createKeyFile(this.source.path) : undefined);
    if (!this.fileKey) {
      throw new SecretStorageUnavailableError("The secret key file is missing.");
    }
    return this.fileKey;
  }
}

function readKeyFile(path: string): string | undefined {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new SecretStorageUnavailableError(
      `OpenRegulars cannot read its secret key file at ${path}. Restore the file or the server's permission to read it. Or set ${SECRET_KEY_ENV} on the server and enter saved passwords and keys again.`
    );
  }
  if (contents.length < MIN_KEY_CHARACTERS) {
    throw new SecretStorageUnavailableError(
      `The secret key file at ${path} is damaged. Restore it from a backup. Or delete it, or set ${SECRET_KEY_ENV} on the server, and enter saved passwords and keys again.`
    );
  }
  try {
    if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, OWNER_ONLY);
  } catch {
    // Some filesystems have no owner-only mode; the key still works there.
  }
  return contents;
}

function createKeyFile(path: string): string {
  const key = randomBytes(32).toString("base64");
  try {
    writeFileSync(path, `${key}\n`, { mode: OWNER_ONLY, flag: "wx" });
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const existing = readKeyFile(path);
      if (existing) return existing;
    }
    throw new SecretStorageUnavailableError(
      `OpenRegulars could not create its secret key file at ${path}. Check that the server may write next to its database, or set ${SECRET_KEY_ENV}.`
    );
  }
}
