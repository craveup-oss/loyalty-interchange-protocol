import { describe, expect, it } from "vitest";
import {
  AiError,
  aiBaseAddress,
  aiKeyScope,
  aiSettingsChangeClearsKey,
  isNeverAllowedAiAddress,
  isOwnNetworkHost,
  resolveAiDestination
} from "@loyalty-interchange/server";

const kindOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof AiError ? error.kind : `other: ${String(error)}`;
  }
  return "no error";
};

describe("AI provider addresses", () => {
  it.each(["localhost", "127.0.0.1", "10.1.2.3", "172.20.0.4", "192.168.1.20", "100.64.0.9", "169.254.1.1", "::1", "[fd00::5]", "fe80::1", "ollama", "kitchen-pc.local", "ai.lan", "box.home.arpa", "::ffff:192.168.1.9"])(
    "treats %s as the owner's own network",
    (host) => {
      expect(isOwnNetworkHost(host)).toBe(true);
    }
  );

  it.each(["api.anthropic.com", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111", "ai.example.test", "::ffff:8.8.8.8", "[::ffff:808:808]"])(
    "treats %s as somewhere else",
    (host) => {
      expect(isOwnNetworkHost(host)).toBe(false);
    }
  );

  it("always uses Anthropic's own address for the hosted provider", () => {
    expect(aiBaseAddress({ provider: "anthropic", address: "https://elsewhere.example.test" }).href).toBe("https://api.anthropic.com/");
  });

  it("needs an address for an OpenAI-compatible service", () => {
    expect(kindOf(() => aiBaseAddress({ provider: "openai-compatible" }))).toBe("no_address");
    expect(kindOf(() => aiBaseAddress({ provider: "openai-compatible", address: "  " }))).toBe("no_address");
  });

  it.each([
    "http://ai.example.test/v1",
    "https://127.0.0.1/v1",
    "https://192.168.1.20:8080/v1",
    "https://ai.internal/v1",
    "https://localhost/v1",
    "https://user:secret@ai.example.test/v1",
    "https://ai.example.test/v1#frag",
    "https://ai.example.test/v1?key=abc",
    "ftp://ai.example.test",
    "not an address"
  ])("refuses %s for an OpenAI-compatible service", (address) => {
    expect(kindOf(() => aiBaseAddress({ provider: "openai-compatible", address }))).toBe("address_not_allowed");
  });

  it("accepts a public HTTPS address and drops trailing slashes", () => {
    expect(aiBaseAddress({ provider: "openai-compatible", address: " https://ai.example.test/v1/ " }).href).toBe("https://ai.example.test/v1");
  });

  it("lets the local model use loopback and private addresses over plain HTTP", () => {
    expect(aiBaseAddress({ provider: "local" }).href).toBe("http://localhost:11434/");
    expect(aiBaseAddress({ provider: "local", address: "http://192.168.1.20:11434" }).host).toBe("192.168.1.20:11434");
    expect(aiBaseAddress({ provider: "local", address: "http://kitchen-pc.local:11434/" }).hostname).toBe("kitchen-pc.local");
  });

  it("makes the local model use HTTPS once the address is not on the owner's network", () => {
    expect(kindOf(() => aiBaseAddress({ provider: "local", address: "http://ollama.example.test:11434" }))).toBe("address_not_allowed");
    expect(aiBaseAddress({ provider: "local", address: "https://ollama.example.test" }).hostname).toBe("ollama.example.test");
    expect(kindOf(() => aiBaseAddress({ provider: "local", address: "https://user:pw@192.168.1.20" }))).toBe("address_not_allowed");
    expect(kindOf(() => aiBaseAddress({ provider: "local", address: "file:///etc/passwd" }))).toBe("address_not_allowed");
  });

  it("refuses link-local and cloud-metadata destinations even for the local model", () => {
    for (const address of [
      "http://169.254.169.254",
      "http://169.254.10.20:11434",
      "http://[fe80::1]:11434",
      "http://[::ffff:169.254.169.254]",
      "http://[fd00:ec2::254]",
      "http://100.100.100.200",
      "http://metadata",
      "http://metadata.google.internal",
      "https://metadata.goog",
      "http://instance-data",
      "http://instance-data.ec2.internal"
    ]) {
      expect(kindOf(() => aiBaseAddress({ provider: "local", address })), address).toBe("address_not_allowed");
    }
    expect(kindOf(() => aiBaseAddress({ provider: "openai-compatible", address: "https://metadata.goog/v1" }))).toBe("address_not_allowed");
  });

  it.each(["169.254.169.254", "169.254.0.1", "fe80::1", "febf::1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "fd00:ec2::254", "100.100.100.200"])(
    "never allows %s",
    (address) => {
      expect(isNeverAllowedAiAddress(address)).toBe(true);
    }
  );

  it.each(["127.0.0.1", "192.168.1.20", "10.0.0.5", "::1", "fd00::5", "8.8.8.8"])("does not class %s as link-local or metadata", (address) => {
    expect(isNeverAllowedAiAddress(address)).toBe(false);
  });

  it("checks DNS for hosted and OpenAI-compatible services and hands back the addresses it checked", async () => {
    const url = new URL("https://ai.example.test/v1/chat/completions");
    await expect(resolveAiDestination("openai-compatible", url, { resolver: async () => ["8.8.8.8", "1.1.1.1"] })).resolves.toEqual(["8.8.8.8", "1.1.1.1"]);
    await expect(resolveAiDestination("openai-compatible", url, { resolver: async () => ["8.8.8.8", "10.0.0.5"] })).rejects.toMatchObject({ kind: "address_not_allowed" });
    await expect(resolveAiDestination("openai-compatible", url, { allowPrivateNetworks: true, resolver: async () => ["10.0.0.5"] })).rejects.toMatchObject({
      kind: "address_not_allowed"
    });
    await expect(resolveAiDestination("anthropic", url, { resolver: async () => [] })).rejects.toMatchObject({ kind: "address_not_allowed" });
    await expect(
      resolveAiDestination("openai-compatible", url, {
        resolver: async () => {
          throw new Error("ENOTFOUND ai.example.test");
        }
      })
    ).rejects.toMatchObject({ kind: "unreachable" });
  });

  it("uses a literal address as it is, without asking DNS", async () => {
    const resolver = async (): Promise<string[]> => {
      throw new Error("must not be called");
    };
    await expect(resolveAiDestination("anthropic", new URL("https://8.8.8.8/v1/messages"), { resolver })).resolves.toEqual(["8.8.8.8"]);
    await expect(resolveAiDestination("local", new URL("http://192.168.1.20:11434/api/chat"), { allowPrivateNetworks: true, resolver })).resolves.toEqual(["192.168.1.20"]);
    await expect(resolveAiDestination("local", new URL("http://[::1]:11434/api/chat"), { allowPrivateNetworks: true, resolver })).resolves.toEqual(["::1"]);
    await expect(resolveAiDestination("local", new URL("http://169.254.169.254/api/chat"), { allowPrivateNetworks: true, resolver })).rejects.toMatchObject({
      kind: "address_not_allowed"
    });
  });

  it("keeps local models switched off unless the server operator allows private networks", async () => {
    const url = new URL("http://kitchen-pc.local:11434/api/chat");
    const resolver = async (): Promise<string[]> => ["192.168.1.20"];
    await expect(resolveAiDestination("local", url, { resolver })).rejects.toMatchObject({ kind: "local_off" });
    await expect(resolveAiDestination("local", url, { allowPrivateNetworks: false, resolver })).rejects.toMatchObject({ kind: "local_off" });
    await expect(resolveAiDestination("local", url, { allowPrivateNetworks: true, resolver })).resolves.toEqual(["192.168.1.20"]);
  });

  it("refuses a local name that resolves to a link-local or metadata address", async () => {
    const url = new URL("http://kitchen-pc.local:11434/api/chat");
    for (const answer of [["169.254.169.254"], ["192.168.1.20", "fe80::1"], ["::ffff:169.254.169.254"], []]) {
      await expect(resolveAiDestination("local", url, { allowPrivateNetworks: true, resolver: async () => answer })).rejects.toMatchObject({
        kind: "address_not_allowed"
      });
    }
    await expect(
      resolveAiDestination("local", url, {
        allowPrivateNetworks: true,
        resolver: async () => {
          throw new Error("ENOTFOUND");
        }
      })
    ).rejects.toMatchObject({ kind: "unreachable" });
  });

  it("ties a key to one provider and one host", () => {
    const saved = { provider: "openai-compatible", address: "https://ai.example.test/v1" } as const;
    expect(aiKeyScope(saved)).toBe("openai-compatible|https://ai.example.test");
    expect(aiSettingsChangeClearsKey(saved, { ...saved, address: "https://ai.example.test/v2/" })).toBe(false);
    expect(aiSettingsChangeClearsKey(saved, { ...saved, address: "https://other.example.test/v1" })).toBe(true);
    expect(aiSettingsChangeClearsKey(saved, { ...saved, address: "https://ai.example.test:8443/v1" })).toBe(true);
    expect(aiSettingsChangeClearsKey(saved, { provider: "anthropic" })).toBe(true);
    expect(aiSettingsChangeClearsKey(saved, { ...saved, address: "nonsense" })).toBe(true);
    expect(aiSettingsChangeClearsKey({ provider: "anthropic" }, { provider: "anthropic", address: "ignored" })).toBe(false);
  });
});
