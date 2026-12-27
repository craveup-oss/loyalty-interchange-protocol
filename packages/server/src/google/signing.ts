import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { GoogleSecretStore } from "./interfaces.js";

function mac(key: string, purpose: string, payload: string): Buffer {
  return createHmac("sha256", key).update(`${purpose}\n${payload}`).digest();
}

/** A token that carries its payload in the clear and cannot be altered or reused for another purpose. */
export function signGoogleToken(key: string, purpose: string, payload: string): string {
  return `${Buffer.from(payload, "utf8").toString("base64url")}.${mac(key, purpose, payload).toString("base64url")}`;
}

export function readGoogleToken(key: string, purpose: string, token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1] || !/^[A-Za-z0-9_-]+$/.test(parts[0] + parts[1])) return undefined;
  const payload = Buffer.from(parts[0], "base64url").toString("utf8");
  const given = Buffer.from(parts[1], "base64url");
  const expected = mac(key, purpose, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  // Refuses a second spelling of the same payload, so one guest has one link.
  return Buffer.from(payload, "utf8").toString("base64url") === parts[0] ? payload : undefined;
}

/** The install's own signing key, made on first use and kept through the secrets interface. */
export async function googleSigningKey(secrets: GoogleSecretStore): Promise<string> {
  const stored = await secrets.read("google.signing_key");
  if (stored) return stored;
  const created = randomBytes(32).toString("base64url");
  await secrets.write("google.signing_key", created);
  return created;
}
