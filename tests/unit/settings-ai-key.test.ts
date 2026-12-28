import { describe, expect, it } from "vitest";
import { hostedTransport, useFakes } from "./ai-fake-provider.js";
import { AI_KEY, NEXT_KEY, aiHarness, localReply } from "./settings-ai-kit.js";
import { MemoryStore } from "./settings-fixtures.js";
import { aiKeyScope } from "../../packages/server/src/ai/address.js";

/** A store where another server gets its save in just before this one's next save. */
class RacingStore extends MemoryStore {
  public beforeNextSave: (() => Promise<void>) | undefined;
  public override async save(...args: Parameters<MemoryStore["save"]>): Promise<number> {
    const first = this.beforeNextSave;
    this.beforeNextSave = undefined;
    await first?.();
    return super.save(...args);
  }
}

const fake = useFakes();
const HOSTED = "https://ai.example.test";

describe("the key belongs to one provider at one address", () => {
  const keyed = async () => {
    const harness = await aiHarness();
    await harness.save({ provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1" }, { api_key: AI_KEY });
    return harness;
  };

  it("is removed when the provider or the address changes, and kept by every other change", async () => {
    for (const values of [{ provider: "mistral" }, { address: "https://other.example.test/v1" }, { address: `${HOSTED}/another/v1` }]) {
      const { save, ai, view } = await keyed();
      await save(values);
      expect(await ai.readSecret("api_key")).toEqual({ state: "missing" });
      expect((await view()).secrets).toEqual({ api_key: { set: false } });
    }
    const { save, ai } = await keyed();
    await save({ address: `${HOSTED}/v1/`, model: "house-model-2", creativity: "precise", timeout_seconds: 30 });
    expect(await ai.readSecret("api_key")).toEqual({ state: "saved", value: AI_KEY });
  });

  it("keeps a new key that arrives in the same save as the new provider", async () => {
    const { save, ai } = await keyed();
    await save({ provider: "mistral" }, { api_key: NEXT_KEY });
    expect(await ai.readSecret("api_key")).toEqual({ state: "saved", value: NEXT_KEY });
  });

  it("needs somewhere to belong: no key for the local model, none before there is an address", async () => {
    const local = await aiHarness();
    await expect(local.save({}, { api_key: AI_KEY })).rejects.toThrowError("The local model needs no key, so none is saved.");
    await local.save({ provider: "openai-compatible" });
    await expect(local.save({}, { api_key: AI_KEY })).rejects.toThrowError("Add the address first, then the key.");
    expect(await local.ai.readSecret("api_key")).toEqual({ state: "missing" });
  });

  it("is not sent anywhere else, even if the stored address was changed behind the save", async () => {
    const server = await fake(localReply());
    const { ai, run } = await aiHarness({ transport: hostedTransport("https://elsewhere.example.test", server) });
    await ai.change(() => ({
      values: { enabled: false, provider: "openai-compatible", address: "https://elsewhere.example.test/v1", only_promise_from_facts: true, key_id: "one", key_scope: aiKeyScope({ provider: "openai-compatible", address: `${HOSTED}/v1` }) },
      secrets: { api_key: AI_KEY }
    }));

    await run("models");

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.headers.authorization).toBeUndefined();
  });

  it("is not sent to another path on the same server, even if the stored address was changed behind the save", async () => {
    const server = await fake(localReply());
    const { ai, run } = await aiHarness({ transport: hostedTransport(HOSTED, server) });
    const stored = (address: string) => ai.change(() => ({
      values: { enabled: false, provider: "openai-compatible", address, only_promise_from_facts: true, key_id: "one", key_scope: aiKeyScope({ provider: "openai-compatible", address: `${HOSTED}/v1` }) },
      secrets: { api_key: AI_KEY }
    }));

    await stored(`${HOSTED}/another/v1`);
    await run("models");
    await stored(`${HOSTED}/v1/`);
    await run("models");

    expect(server.requests.map(({ headers }) => headers.authorization)).toEqual([undefined, `Bearer ${AI_KEY}`]);
  });

  it("typed for another path on the same server is refused", async () => {
    const { settings, ai } = await aiHarness();
    await settings.update("ai", { values: { provider: "openai-compatible", address: `${HOSTED}/v1` } });
    await expect(settings.update("ai", { values: { key_for: { provider: "openai-compatible", address: `${HOSTED}/another/v1` } }, secrets: { api_key: AI_KEY } }))
      .rejects.toMatchObject({ code: "ai_key_scope_changed", status: 409 });
    await settings.update("ai", { values: { key_for: { provider: "openai-compatible", address: `${HOSTED}/v1/` } }, secrets: { api_key: AI_KEY } });
    expect(await ai.readSecret("api_key")).toEqual({ state: "saved", value: AI_KEY });
  });

  it("gets an ID of its own every time it is saved, so nothing kept for one key fits another", async () => {
    const { save, view } = await keyed();
    const first = (await view()).values["key_id"];
    await save({}, { api_key: null });
    expect((await view()).values["key_id"]).toBeUndefined();
    await save({}, { api_key: AI_KEY });
    const second = (await view()).values["key_id"];
    expect(typeof first).toBe("string");
    expect(typeof second).toBe("string");
    expect(second).not.toBe(first);
  });
});

describe("a key is saved for the service and address the owner is looking at", () => {
  const MISMATCH = "The API key was not saved, because the service or address on this screen is no longer the one that is saved. Check the server address, then enter the key again.";
  const compatible = async (address: string, options: Parameters<typeof aiHarness>[0] = {}) => {
    const harness = await aiHarness(options);
    await harness.save({ provider: "openai-compatible", address, model: "gemma4" });
    return harness;
  };
  const sentKeys = (server: { requests: Array<{ headers: { authorization?: string | undefined } }> }) => server.requests.map(({ headers }) => headers.authorization);

  it("is refused when it does not say what it is for", async () => {
    const { settings, ai } = await compatible(`${HOSTED}/v1`);
    await expect(settings.update("ai", { secrets: { api_key: AI_KEY } })).rejects.toMatchObject({
      message: "The API key was not saved, because it did not say which service it is for. Reload this page and enter it again.",
      code: "ai_key_unbound",
      status: 409
    });
    expect(await ai.readSecret("api_key")).toEqual({ state: "missing" });
  });

  it("is refused when the saved address is not the one on the owner's screen, and never reaches that address", async () => {
    const seen = await fake(localReply());
    const stored = await fake(localReply());
    const { settings, ai, run, view } = await compatible(stored.url);

    await expect(settings.update("ai", { values: { key_for: { provider: "openai-compatible", address: seen.url } }, secrets: { api_key: AI_KEY } }))
      .rejects.toMatchObject({ message: MISMATCH, code: "ai_key_scope_changed", status: 409 });
    await expect(settings.update("ai", { values: { key_for: { provider: "mistral", address: "" } }, secrets: { api_key: AI_KEY } })).rejects.toMatchObject({ code: "ai_key_scope_changed" });
    await expect(settings.update("ai", { values: { key_for: { provider: "openai-compatible", address: "not an address" } }, secrets: { api_key: AI_KEY } })).rejects.toMatchObject({ code: "ai_key_scope_changed" });

    expect(await ai.readSecret("api_key")).toEqual({ state: "missing" });
    await run("models");
    await run("test");
    expect(sentKeys(stored)).toEqual([undefined, undefined]);
    expect(seen.requests).toHaveLength(0);
    expect((await view()).values).not.toHaveProperty("key_for");
  });

  it("typed for one provider is refused once another provider is saved, and that provider never sees it", async () => {
    const first = await fake(localReply());
    const second = await fake(localReply());
    const { settings, save, run, ai } = await compatible(first.url);
    await save({ provider: "lm-studio", address: second.url, model: "gemma4" });

    await expect(settings.update("ai", { values: { key_for: { provider: "openai-compatible", address: first.url } }, secrets: { api_key: AI_KEY } }))
      .rejects.toMatchObject({ message: MISMATCH, code: "ai_key_scope_changed", status: 409 });

    expect(await ai.readSecret("api_key")).toEqual({ state: "missing" });
    await run("models");
    await run("test");
    expect(sentKeys(second)).toEqual([undefined, undefined]);
    expect(first.requests).toHaveLength(0);
  });

  it("is saved when it matches, and what it was for is not stored", async () => {
    const server = await fake(localReply());
    const { settings, run, view } = await compatible(server.url);

    await settings.update("ai", { values: { key_for: { provider: "openai-compatible", address: `${server.url}/` } }, secrets: { api_key: AI_KEY } });

    expect((await view()).values).not.toHaveProperty("key_for");
    await run("models");
    expect(sentKeys(server)).toEqual([`Bearer ${AI_KEY}`]);
  });

  it("may arrive with the new address in the same save", async () => {
    const old = await fake(localReply());
    const next = await fake(localReply());
    const { settings, run } = await compatible(old.url);

    await settings.update("ai", { values: { address: next.url, key_for: { provider: "openai-compatible", address: next.url } }, secrets: { api_key: AI_KEY } });
    await run("models");

    expect(sentKeys(next)).toEqual([`Bearer ${AI_KEY}`]);
    expect(old.requests).toHaveLength(0);
  });

  it("is refused in one tab after another tab changed the address", async () => {
    const first = await fake(localReply());
    const second = await fake(localReply());
    const tab = await compatible(first.url);
    const otherTab = await aiHarness({ store: tab.store });
    await otherTab.save({ address: second.url });

    await expect(tab.settings.update("ai", { values: { key_for: { provider: "openai-compatible", address: first.url } }, secrets: { api_key: AI_KEY } }))
      .rejects.toMatchObject({ code: "ai_key_scope_changed", status: 409 });

    await tab.run("models");
    await otherTab.run("test");
    expect(sentKeys(second)).toEqual([undefined, undefined]);
    expect(first.requests).toHaveLength(0);
  });

  it("is checked again when the save has to be retried on top of another server's change", async () => {
    const first = await fake(localReply());
    const second = await fake(localReply());
    const store = new RacingStore();
    const tab = await compatible(first.url, { store });
    const elsewhere = await aiHarness({ store });
    store.beforeNextSave = async () => { await elsewhere.save({ address: second.url }); };

    await expect(tab.settings.update("ai", { values: { key_for: { provider: "openai-compatible", address: first.url } }, secrets: { api_key: AI_KEY } }))
      .rejects.toMatchObject({ code: "ai_key_scope_changed", status: 409 });

    expect(await tab.ai.readSecret("api_key")).toEqual({ state: "missing" });
    expect((await tab.ai.values()).address).toBe(second.url);
    await tab.run("models");
    expect(sentKeys(second)).toEqual([undefined]);
    expect(first.requests).toHaveLength(0);
  });

  it("needs nothing said to remove a key", async () => {
    const { settings, save, ai } = await compatible(`${HOSTED}/v1`);
    await save({}, { api_key: AI_KEY });
    await settings.update("ai", { secrets: { api_key: null } });
    expect(await ai.readSecret("api_key")).toEqual({ state: "missing" });
  });
});
