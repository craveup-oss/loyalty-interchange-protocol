import { describe, expect, it } from "vitest";
import {
  assertSafeOutboundDestination,
  assertSafeOutboundUrl,
  isPrivateOrReservedAddress
} from "@loyalty-interchange/server";

describe("outbound URL policy", () => {
  it.each([
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.0.1",
    "::1",
    "fd00::1",
    "fe80::1",
    "64:ff9b::10.0.0.5",
    "64:ff9b::7f00:1",
    "0064:ff9b:0:0::a9fe:a9fe",
    "64:ff9b:1::808:808",
    "2002:a00:5::1",
    "2002:c0a8:1::",
    "0:0:0:0:0:ffff:10.0.0.5",
    "0:0:0:0:ffff:0:10.0.0.5",
    "0:0:0:0:0:0:0:1",
    "0:0::1",
    "2001:0db8::1"
  ])("classifies %s as non-public", (address) => {
    expect(isPrivateOrReservedAddress(address)).toBe(true);
  });

  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "64:ff9b::8.8.8.8", "2002:808:808::1"])(
    "classifies %s as public",
    (address) => {
      expect(isPrivateOrReservedAddress(address)).toBe(false);
    }
  );

  it("rejects private literals, local names, credentials, fragments, and public HTTP", () => {
    for (const value of [
      "https://127.0.0.1/hooks",
      "https://169.254.169.254/latest/meta-data",
      "https://service.internal/hooks",
      "https://user:password@receiver.example/hooks",
      "https://receiver.example/hooks#fragment",
      "http://receiver.example/hooks"
    ]) {
      expect(() => assertSafeOutboundUrl(value)).toThrow();
    }
  });

  it("rejects a public hostname when any DNS answer is private", async () => {
    await expect(assertSafeOutboundDestination("https://receiver.example/hooks", {
      resolver: async () => ["203.0.113.10", "10.0.0.5"]
    })).rejects.toThrow(/private|reserved/);
  });

  it("accepts public HTTPS and an explicit private-network development opt-in", async () => {
    await expect(assertSafeOutboundDestination("https://receiver.example/hooks", {
      resolver: async () => ["8.8.8.8"]
    })).resolves.toBeInstanceOf(URL);
    expect(assertSafeOutboundUrl("http://127.0.0.1:4000/hooks", {
      allowPrivateNetworks: true
    }).hostname).toBe("127.0.0.1");
  });
});
