import { describe, expect, it } from "vitest";
import { aiBaseAddress, aiKeyScope, aiSettingsChangeClearsKey, aiAddressOnOwnNetwork, isNeverAllowedAiAddress, isOwnNetworkHost, resolveAiDestination } from "../../packages/server/src/ai/address.js";
import { AiError } from "../../packages/server/src/ai/errors.js";
import { AI_PROVIDER_TRAITS } from "../../packages/server/src/ai/traits.js";
import { AI_PROVIDER_KINDS } from "../../packages/server/src/ai/types.js";

const kindOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof AiError ? error.kind : `other: ${String(error)}`;
  }
  return "no error";
};
const on = { allowPrivateNetworks: true };
const OWN_NETWORK_KINDS = ["local", "lm-studio", "openai-compatible"] as const;
const NEVER = [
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
];

describe("AI provider kinds", () => {
  it("offers five providers", () => {
    expect([...AI_PROVIDER_KINDS]).toEqual(["local", "lm-studio", "openai-compatible", "anthropic", "mistral"]);
  });

  it("says what each one needs", () => {
    expect(AI_PROVIDER_TRAITS.local).toMatchObject({ defaultAddress: "http://localhost:11434", key: "none", ownHardware: true, ownNetwork: true, thinkingSwitch: true });
    expect(AI_PROVIDER_TRAITS["lm-studio"]).toMatchObject({ defaultAddress: "http://localhost:1234", key: "optional", ownHardware: true, ownNetwork: true, thinkingSwitch: false });
    expect(AI_PROVIDER_TRAITS["openai-compatible"]).toMatchObject({ key: "optional", ownHardware: false, ownNetwork: true, thinkingSwitch: true });
    expect(AI_PROVIDER_TRAITS.anthropic).toMatchObject({ fixedAddress: "https://api.anthropic.com", key: "required", ownHardware: false, ownNetwork: false, thinkingSwitch: false });
    expect(AI_PROVIDER_TRAITS.anthropic.temperature).toBeUndefined();
    expect(AI_PROVIDER_TRAITS.mistral).toMatchObject({ fixedAddress: "https://api.mistral.ai", key: "required", ownHardware: false, ownNetwork: false, thinkingSwitch: true });
    for (const kind of AI_PROVIDER_KINDS) expect(AI_PROVIDER_TRAITS[kind]).not.toHaveProperty("defaultModel");
  });
});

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

  it("always uses the hosted providers' own addresses, whatever is typed", () => {
    expect(aiBaseAddress({ provider: "anthropic", address: "https://elsewhere.example.test" }).href).toBe("https://api.anthropic.com/");
    expect(aiBaseAddress({ provider: "mistral", address: "http://192.168.1.20" }, on).href).toBe("https://api.mistral.ai/");
  });

  it("needs an address for an OpenAI-compatible service", () => {
    expect(kindOf(() => aiBaseAddress({ provider: "openai-compatible" }))).toBe("no_address");
    expect(kindOf(() => aiBaseAddress({ provider: "openai-compatible", address: "  " }, on))).toBe("no_address");
  });

  it.each([
    "http://ai.example.test/v1",
    "https://user:secret@ai.example.test/v1",
    "https://ai.example.test/v1#frag",
    "https://ai.example.test/v1?key=abc",
    "ftp://ai.example.test",
    "file:///etc/passwd",
    "not an address"
  ])("refuses %s for every provider that takes an address, whatever the server allows", (address) => {
    for (const provider of OWN_NETWORK_KINDS) {
      expect(kindOf(() => aiBaseAddress({ provider, address }, on)), provider).toBe("address_not_allowed");
    }
    expect(kindOf(() => aiBaseAddress({ provider: "openai-compatible", address }))).toBe("address_not_allowed");
  });

  it("accepts a public HTTPS address and drops trailing slashes", () => {
    expect(aiBaseAddress({ provider: "openai-compatible", address: " https://ai.example.test/v1/ " }).href).toBe("https://ai.example.test/v1");
    expect(aiBaseAddress({ provider: "openai-compatible", address: "https://ai.example.test/v1/" }, on).href).toBe("https://ai.example.test/v1");
  });

  it("keeps the owner's own network out of reach where the server operator has not allowed it", () => {
    for (const address of ["https://127.0.0.1/v1", "http://192.168.1.20:8080/v1", "https://ai.internal/v1", "http://localhost:1234/v1"]) {
      expect(kindOf(() => aiBaseAddress({ provider: "openai-compatible", address })), address).toBe("local_off");
    }
    for (const provider of ["local", "lm-studio"] as const) {
      expect(kindOf(() => aiBaseAddress({ provider }))).toBe("local_off");
      expect(kindOf(() => aiBaseAddress({ provider, address: "https://models.example.test" }, { allowPrivateNetworks: false }))).toBe("local_off");
    }
  });

  it("lets all three own-network providers use loopback and private addresses once the operator allows it", () => {
    expect(aiBaseAddress({ provider: "local" }, on).href).toBe("http://localhost:11434/");
    expect(aiBaseAddress({ provider: "lm-studio" }, on).href).toBe("http://localhost:1234/");
    for (const provider of OWN_NETWORK_KINDS) {
      expect(aiBaseAddress({ provider, address: "http://192.168.1.20:11434" }, on).host).toBe("192.168.1.20:11434");
      expect(aiBaseAddress({ provider, address: "http://kitchen-pc.local:1234/" }, on).hostname).toBe("kitchen-pc.local");
      expect(aiBaseAddress({ provider, address: "https://models.example.test" }, on).hostname).toBe("models.example.test");
    }
  });

  it("allows plain HTTP only on the owner's own network", () => {
    for (const provider of OWN_NETWORK_KINDS) {
      expect(kindOf(() => aiBaseAddress({ provider, address: "http://models.example.test:11434" }, on))).toBe("address_not_allowed");
      expect(kindOf(() => aiBaseAddress({ provider, address: "https://user:pw@192.168.1.20" }, on))).toBe("address_not_allowed");
    }
  });

  it("refuses link-local and cloud-metadata destinations for every provider, even when private networks are allowed", () => {
    for (const provider of OWN_NETWORK_KINDS) {
      for (const address of NEVER) expect(kindOf(() => aiBaseAddress({ provider, address }, on)), `${provider} ${address}`).toBe("address_not_allowed");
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

  it("only calls an address the owner's own network when the name plainly is", () => {
    expect(aiAddressOnOwnNetwork({ provider: "local" })).toBe(true);
    expect(aiAddressOnOwnNetwork({ provider: "lm-studio", address: "http://192.168.1.20:1234" })).toBe(true);
    expect(aiAddressOnOwnNetwork({ provider: "openai-compatible", address: "http://kitchen-pc.local:8080/v1" })).toBe(true);
    expect(aiAddressOnOwnNetwork({ provider: "openai-compatible", address: "https://ai.example.test/v1" })).toBe(false);
    expect(aiAddressOnOwnNetwork({ provider: "local", address: "https://models.example.test" })).toBe(false);
    expect(aiAddressOnOwnNetwork({ provider: "local", address: "nonsense" })).toBe(false);
    expect(aiAddressOnOwnNetwork({ provider: "anthropic", address: "http://localhost" })).toBe(false);
    expect(aiAddressOnOwnNetwork({ provider: "mistral" })).toBe(false);
  });
});

describe("AI destination check", () => {
  const url = new URL("https://ai.example.test/v1/chat/completions");

  it("checks DNS for hosted services and hands back the addresses it checked", async () => {
    await expect(resolveAiDestination("openai-compatible", url, { resolver: async () => ["8.8.8.8", "1.1.1.1"] })).resolves.toEqual(["8.8.8.8", "1.1.1.1"]);
    await expect(resolveAiDestination("openai-compatible", url, { resolver: async () => ["8.8.8.8", "10.0.0.5"] })).rejects.toMatchObject({ kind: "address_not_allowed" });
    await expect(resolveAiDestination("anthropic", url, { resolver: async () => [] })).rejects.toMatchObject({ kind: "address_not_allowed" });
    await expect(
      resolveAiDestination("openai-compatible", url, {
        resolver: async () => {
          throw new Error("ENOTFOUND ai.example.test");
        }
      })
    ).rejects.toMatchObject({ kind: "unreachable" });
  });

  it("keeps Anthropic and Mistral on the public internet even when private networks are allowed", async () => {
    for (const provider of ["anthropic", "mistral"] as const) {
      await expect(resolveAiDestination(provider, url, { ...on, resolver: async () => ["10.0.0.5"] })).rejects.toMatchObject({ kind: "address_not_allowed" });
      await expect(resolveAiDestination(provider, url, { ...on, resolver: async () => ["8.8.8.8"] })).resolves.toEqual(["8.8.8.8"]);
    }
  });

  it("uses a literal address as it is, without asking DNS", async () => {
    const resolver = async (): Promise<string[]> => {
      throw new Error("must not be called");
    };
    await expect(resolveAiDestination("anthropic", new URL("https://8.8.8.8/v1/messages"), { resolver })).resolves.toEqual(["8.8.8.8"]);
    await expect(resolveAiDestination("local", new URL("http://192.168.1.20:11434/v1/models"), { ...on, resolver })).resolves.toEqual(["192.168.1.20"]);
    await expect(resolveAiDestination("lm-studio", new URL("http://[::1]:1234/v1/models"), { ...on, resolver })).resolves.toEqual(["::1"]);
    await expect(resolveAiDestination("local", new URL("http://169.254.169.254/v1/models"), { ...on, resolver })).rejects.toMatchObject({ kind: "address_not_allowed" });
  });

  it("keeps models on the owner's own network switched off unless the server operator allows them", async () => {
    const own = new URL("http://kitchen-pc.local:11434/v1/chat/completions");
    const resolver = async (): Promise<string[]> => ["192.168.1.20"];
    for (const provider of ["local", "lm-studio"] as const) {
      await expect(resolveAiDestination(provider, own, { resolver })).rejects.toMatchObject({ kind: "local_off" });
      await expect(resolveAiDestination(provider, own, { allowPrivateNetworks: false, resolver })).rejects.toMatchObject({ kind: "local_off" });
    }
    await expect(resolveAiDestination("openai-compatible", url, { resolver })).rejects.toMatchObject({ kind: "address_not_allowed" });
    for (const provider of OWN_NETWORK_KINDS) {
      await expect(resolveAiDestination(provider, own, { ...on, resolver })).resolves.toEqual(["192.168.1.20"]);
      await expect(resolveAiDestination(provider, url, { ...on, resolver })).resolves.toEqual(["192.168.1.20"]);
    }
  });

  it("refuses a name that resolves to a link-local or metadata address, for all three own-network providers", async () => {
    const own = new URL("http://kitchen-pc.local:11434/v1/chat/completions");
    for (const provider of OWN_NETWORK_KINDS) {
      for (const answer of [["169.254.169.254"], ["192.168.1.20", "fe80::1"], ["::ffff:169.254.169.254"], ["100.100.100.200"], []]) {
        await expect(resolveAiDestination(provider, own, { ...on, resolver: async () => answer }), `${provider} ${answer.join()}`).rejects.toMatchObject({
          kind: "address_not_allowed"
        });
        await expect(resolveAiDestination(provider, url, { ...on, resolver: async () => answer })).rejects.toMatchObject({ kind: "address_not_allowed" });
      }
      await expect(
        resolveAiDestination(provider, own, {
          ...on,
          resolver: async () => {
            throw new Error("ENOTFOUND");
          }
        })
      ).rejects.toMatchObject({ kind: "unreachable" });
    }
  });

  it("does not let a name that looks like the owner's network lead anywhere else", async () => {
    const own = new URL("http://kitchen-pc.local:11434/v1/chat/completions");
    const secure = new URL("https://ai.lan/v1/chat/completions");
    for (const provider of OWN_NETWORK_KINDS) {
      for (const answer of [["8.8.8.8"], ["192.168.1.20", "8.8.8.8"], ["2606:4700:4700::1111"]]) {
        await expect(resolveAiDestination(provider, own, { ...on, resolver: async () => answer }), `${provider} ${answer.join()}`).rejects.toMatchObject({
          kind: "address_not_allowed"
        });
        await expect(resolveAiDestination(provider, secure, { ...on, resolver: async () => answer })).rejects.toMatchObject({ kind: "address_not_allowed" });
      }
      await expect(resolveAiDestination(provider, own, { ...on, resolver: async () => ["192.168.1.20", "fd00::5", "127.0.0.1"] })).resolves.toHaveLength(3);
    }
  });

  it("ties a key to one provider at one whole address, and never repeats the address", () => {
    const saved = { provider: "openai-compatible", address: "https://ai.example.test/v1" } as const;
    expect(aiKeyScope(saved)).toMatch(/^[0-9a-f]{64}$/);
    expect(aiKeyScope({ ...saved, address: " HTTPS://AI.example.test/v1/ " })).toBe(aiKeyScope(saved));
    expect(aiKeyScope({ provider: "lm-studio" })).toBe(aiKeyScope({ provider: "lm-studio", address: "http://localhost:1234" }));
    expect(aiKeyScope({ provider: "mistral" })).not.toBe(aiKeyScope({ provider: "anthropic" }));
    expect(aiSettingsChangeClearsKey(saved, { ...saved, address: "https://ai.example.test/v1/" })).toBe(false);
    expect(aiSettingsChangeClearsKey(saved, { ...saved, address: "https://ai.example.test/v2/" })).toBe(true);
    expect(aiSettingsChangeClearsKey(saved, { ...saved, address: "https://other.example.test/v1" })).toBe(true);
    expect(aiSettingsChangeClearsKey(saved, { ...saved, address: "https://ai.example.test:8443/v1" })).toBe(true);
    expect(aiSettingsChangeClearsKey(saved, { provider: "anthropic" })).toBe(true);
    expect(aiSettingsChangeClearsKey(saved, { provider: "mistral" })).toBe(true);
    expect(aiSettingsChangeClearsKey(saved, { provider: "lm-studio", address: saved.address })).toBe(true);
    expect(aiSettingsChangeClearsKey(saved, { ...saved, address: "nonsense" })).toBe(true);
    expect(aiSettingsChangeClearsKey({ provider: "anthropic" }, { provider: "anthropic", address: "ignored" })).toBe(false);
  });

describe("link-local and metadata addresses in other spellings", () => {
  const on = { allowPrivateNetworks: true };
  const hidden = [
    "fd20:ce::254",
    "FD20:00CE:0:0:0:0:0:254",
    "fd00:0ec2:0000::0254",
    "::169.254.169.254",
    "::a9fe:a9fe",
    "64:ff9b::169.254.169.254",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b::6464:64c8",
    "2002:a9fe:a9fe::1",
    "2002:6464:64c8::",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "64:ff9b:1::808:808",
    "64:ff9b:1:abcd::1",
    "::ffff:0:169.254.169.254",
    "::ffff:0:a9fe:a9fe",
    "fe80::1%eth0"
  ];

  it.each(hidden)("never allows %s", async (address) => {
    expect(isNeverAllowedAiAddress(address)).toBe(true);
    const named = new URL("https://ai.example.test/v1/models");
    for (const policy of [on, {}]) {
      await expect(resolveAiDestination("openai-compatible", named, { ...policy, resolver: async () => ["8.8.8.8", address] })).rejects.toMatchObject({ kind: "address_not_allowed" });
    }
    if (address.includes("%")) return;
    for (const policy of [on, {}]) {
      expect(() => aiBaseAddress({ provider: "openai-compatible", address: `https://[${address}]/v1` }, policy)).toThrowError(expect.objectContaining({ kind: "address_not_allowed" }));
    }
  });

  it.each(["64:ff9b::808:808", "2002:808:808::1", "2001:4860:4860::8888", "fd20:ce::253", "::1"])("does not mistake %s for one", (address) => {
    expect(isNeverAllowedAiAddress(address)).toBe(false);
  });

  it("refuses a private address hidden inside a public-looking one while private networks are off", async () => {
    const named = new URL("https://ai.example.test/v1/models");
    for (const address of ["64:ff9b::10.0.0.5", "2002:c0a8:114::1", "::10.0.0.5", "::ffff:0:10.0.0.5"]) {
      await expect(resolveAiDestination("openai-compatible", named, { resolver: async () => [address] })).rejects.toMatchObject({ kind: "address_not_allowed" });
    }
    await expect(resolveAiDestination("openai-compatible", named, { resolver: async () => ["64:ff9b::808:808"] })).resolves.toEqual(["64:ff9b::808:808"]);
  });
});
});
