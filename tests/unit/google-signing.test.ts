import { describe, expect, it } from "vitest";
import { googleSigningKey, readGoogleToken, signGoogleToken } from "@loyalty-interchange/server";
import { MemorySecretStore } from "./google-fakes.js";

describe("signed Google tokens", () => {
  it("round-trips a payload and refuses a changed token, key or purpose", () => {
    const token = signGoogleToken("key-one", "unsubscribe", "member-001");
    expect(readGoogleToken("key-one", "unsubscribe", token)).toBe("member-001");
    expect(readGoogleToken("key-two", "unsubscribe", token)).toBeUndefined();
    expect(readGoogleToken("key-one", "oauth-state", token)).toBeUndefined();
    const [payload, signature] = token.split(".") as [string, string];
    const other = Buffer.from("member-002", "utf8").toString("base64url");
    expect(readGoogleToken("key-one", "unsubscribe", `${other}.${signature}`)).toBeUndefined();
    for (const broken of ["", ".", payload, `${payload}.`, `.${signature}`, `${payload}.${signature}.x`, `${payload}.AAAA`, `${payload}!.${signature}`]) {
      expect(readGoogleToken("key-one", "unsubscribe", broken), broken).toBeUndefined();
    }
  });

  it("makes one signing key per install and keeps it through the secrets interface", async () => {
    const secrets = new MemorySecretStore();
    const first = await googleSigningKey(secrets);
    expect(first.length).toBeGreaterThanOrEqual(43);
    expect(await googleSigningKey(secrets)).toBe(first);
    expect(await secrets.read("google.signing_key")).toBe(first);
    expect(await googleSigningKey(new MemorySecretStore())).not.toBe(first);
  });
});
