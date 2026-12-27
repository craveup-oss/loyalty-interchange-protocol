import { describe, expect, it } from "vitest";
import { SettingsError } from "@loyalty-interchange/server";
import { hostedTransport, noNetwork, useFakes, MARKER } from "./ai-fake-provider.js";
import { AI_KEY, NEXT_KEY, aiHarness, localReply, withLocalModel, withLocalModel as localModel } from "./settings-ai-kit.js";
import { MemoryStore, OTHER_MASTER, box } from "./settings-fixtures.js";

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
const refusal = async (run: Promise<unknown>): Promise<{ message: string; code: string }> => {
  try {
    await run;
  } catch (error) {
    const { message, code } = error as { message: string; code?: string; kind?: string };
    return { message, code: code ?? `ai_${(error as { kind: string }).kind}` };
  }
  throw new Error("expected a refusal");
};

describe("the AI section as first installed", () => {
  it("is off, with the local model chosen where this server may reach one and no model picked", async () => {
    const { view } = await aiHarness();
    const { values, status, secrets } = await view();
    expect(values).toEqual({ enabled: false, provider: "local", only_promise_from_facts: true, key_changes: 0 });
    expect(status).toEqual({ tone: "off", main: "Off" });
    expect(secrets).toEqual({ api_key: { set: false } });
  });

  it("starts on a hosted card where local models are switched off", async () => {
    const { view } = await aiHarness({ allowPrivate: false });
    expect((await view()).values["provider"]).toBe("anthropic");
  });

  it("makes no request when Settings is read", async () => {
    const { view } = await aiHarness({ transport: noNetwork });
    await expect(view()).resolves.toBeDefined();
  });
});

describe("what a save accepts", () => {
  it("refuses anything the owner cannot set, such as a test result", async () => {
    const { save } = await aiHarness();
    for (const values of [{ last_test: { ok: true } }, { key_scope: "anthropic|https://api.anthropic.com" }, { key_changes: 9 }, { anything: 1 }]) {
      await expect(save(values)).rejects.toThrowError("That cannot be changed here.");
    }
  });

  it("goes back to the new card's own address and no model when another card is chosen", async () => {
    const { save } = await aiHarness();
    await save({ provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1", thinking: "off" });

    const next = await save({ provider: "mistral" });

    expect(next).toMatchObject({ provider: "mistral", thinking: "off" });
    expect(next["address"]).toBeUndefined();
    expect(next["model"]).toBeUndefined();
  });

  it("explains a bad timeout, limit, note or choice and saves none of it", async () => {
    const { save, view } = await aiHarness();
    await expect(save({ timeout_seconds: "4" })).rejects.toThrowError("Set the timeout to a whole number of seconds from 5 to 600, or leave it empty.");
    await expect(save({ monthly_request_limit: "many" })).rejects.toThrowError("Set the monthly limit to a whole number from 1 to 1,000,000, or leave it empty for no limit.");
    await expect(save({ guidance: "x".repeat(2001) })).rejects.toThrowError("Keep the \"how we sound\" note under 2,000 characters.");
    await expect(save({ creativity: "wild" })).rejects.toThrowError("Choose one of the three creativity steps.");
    await expect(save({ thinking: "loud" })).rejects.toThrowError("Choose Automatic or Off.");
    await expect(save({ provider: "other" })).rejects.toThrowError("Choose one of the five AI services.");
    await expect(save({ enabled: "yes" })).rejects.toThrowError("Choose on or off.");
    await expect(save({ model: "a\nb" })).rejects.toThrowError("That is not a model name.");
    expect((await view()).values).toEqual({ enabled: false, provider: "local", only_promise_from_facts: true, key_changes: 0 });
  });

  it("stores typed numbers as numbers, and nothing for an emptied field", async () => {
    const { save } = await aiHarness();
    expect(await save({ timeout_seconds: " 45 ", monthly_request_limit: "200", guidance: "Short and kind.", model: " gemma4 " }))
      .toMatchObject({ timeout_seconds: 45, monthly_request_limit: 200, guidance: "Short and kind.", model: "gemma4" });
    const emptied = await save({ timeout_seconds: "", monthly_request_limit: null, guidance: "  ", model: "" });
    for (const name of ["timeout_seconds", "monthly_request_limit", "guidance", "model"]) expect(emptied[name], name).toBeUndefined();
  });

  it("never stores or repeats an address this server may not use", async () => {
    const { save, view } = await aiHarness();
    await save({ provider: "openai-compatible" });
    for (const address of ["http://169.254.169.254/latest", "https://owner:hunter@ai.example.test/v1", "ftp://ai.example.test", "not an address"]) {
      const { message } = await refusal(save({ address }));
      expect(message).toBe("That address cannot be used. Use an https:// address. Plain http:// works only for a computer on your own network, and only where this server allows it.");
      expect(message).not.toContain("169.254");
    }
    expect((await view()).values["address"]).toBeUndefined();
  });

  it("refuses the local cards and private addresses where the server has them switched off", async () => {
    const { save, view } = await aiHarness({ allowPrivate: false });
    const sentence = "Models on your own computer or network are switched off on this server. Choose a hosted AI service instead, or ask whoever runs this server to switch them on.";
    await expect(save({ provider: "local" })).rejects.toThrowError(sentence);
    await expect(save({ provider: "lm-studio" })).rejects.toThrowError(sentence);
    await expect(save({ provider: "openai-compatible", address: "http://192.168.1.20:8080/v1" })).rejects.toThrowError(sentence);
    expect((await view()).values["provider"]).toBe("anthropic");
  });
});

describe("the key belongs to one provider at one address", () => {
  const keyed = async () => {
    const harness = await aiHarness();
    await harness.save({ provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1" }, { api_key: AI_KEY });
    return harness;
  };

  it("is removed when the provider or the address changes, and kept by every other change", async () => {
    for (const values of [{ provider: "mistral" }, { address: "https://other.example.test/v1" }]) {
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
      values: { enabled: false, provider: "openai-compatible", address: "https://elsewhere.example.test/v1", only_promise_from_facts: true, key_changes: 1, key_scope: `openai-compatible|${HOSTED}` },
      secrets: { api_key: AI_KEY }
    }));

    await run("models");

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.headers.authorization).toBeUndefined();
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

describe("switching AI on", () => {
  it("says everything that is missing and stays off", async () => {
    const { save, view } = await aiHarness();
    await expect(save({ enabled: true })).rejects.toThrowError("AI cannot be switched on yet. Choose a model first.");
    await save({ provider: "openai-compatible" });
    await expect(save({ enabled: true })).rejects.toThrowError("AI cannot be switched on yet. Add the server address and choose a model first.");
    await save({ provider: "anthropic" });
    await expect(save({ enabled: true })).rejects.toThrowError("AI cannot be switched on yet. Add an API key and choose a model first.");
    expect((await view()).values["enabled"]).toBe(false);
  });

  it("switches on once it has what it needs, and the key may come in the same save", async () => {
    const { save, view } = await aiHarness();
    await save({ provider: "anthropic", model: "claude-opus-5-6" });
    expect(await save({ enabled: true }, { api_key: AI_KEY })).toMatchObject({ enabled: true });
    expect((await view()).status).toMatchObject({ tone: "on", main: "Anthropic · claude-opus-5-6" });
  });

  it("says what is missing when something it needs is taken away while on", async () => {
    const { save, view } = await aiHarness();
    await save({ provider: "anthropic", model: "claude-opus-5-6", enabled: true }, { api_key: AI_KEY });

    await save({}, { api_key: null });
    expect((await view()).status).toMatchObject({
      tone: "attention",
      problem: { message: "AI is on but cannot write anything yet.", fix: "Add an API key." }
    });

    await save({ provider: "mistral" });
    expect((await view()).status.problem?.fix).toBe("Add an API key and choose a model.");
  });

  it("asks for a key that can no longer be read to be entered again", async () => {
    const first = await aiHarness();
    await first.save({ provider: "anthropic", model: "claude-opus-5-6", enabled: true }, { api_key: AI_KEY });
    const rekeyed = await aiHarness({ store: first.store, secrets: box(OTHER_MASTER) });

    expect((await rekeyed.view()).status.main).toBe("The API key needs to be entered again");
    expect(await refusal(rekeyed.run("test"))).toEqual({ message: "OpenRegulars can no longer read the saved API key. Enter it again.", code: "ai_key_unreadable" });
  });
});

describe("the model list", () => {
  it("is asked of the saved server just now", async () => {
    const server = await fake(localReply());
    const { run } = await withLocalModel(server);
    expect(await run("models")).toEqual({ models: [{ id: "gemma4", name: "gemma4" }, { id: "house-small", name: "house-small" }] });
  });

  it("says why it could not be fetched, in our words only", async () => {
    const server = await fake(() => ({ status: 401, body: { error: MARKER } }));
    const { run } = await withLocalModel(server);
    const { message, code } = await refusal(run("models"));
    expect(message).toBe("Could not list the models. The AI service did not accept the API key. Check the key in Settings.");
    expect(code).toBe("ai_wrong_key");
  });

  it("takes no address or key from the browser", async () => {
    const server = await fake(localReply());
    const { run } = await withLocalModel(server);
    await expect(run("models", { address: "http://169.254.169.254", api_key: AI_KEY })).rejects.toThrowError("That cannot be sent here.");
    expect(server.requests).toHaveLength(0);
  });
});

describe("Test connection", () => {
  it("keeps a good result with the model asked for, how long it took and when", async () => {
    const server = await fake(localReply());
    const { run, view } = await withLocalModel(server);

    expect(await run("test")).toEqual({ ok: true, kept: true, stamp: (await view()).info["stamp"] });

    const { info, status } = await view();
    expect(info["test"]).toEqual({ ok: true, at: "2026-12-27T18:00:00.000Z", model: "gemma4", seconds: 0 });
    expect(JSON.stringify(await view())).not.toContain("provider-says-this-model");
    expect(status).toEqual({ tone: "off", main: "Off" });
  });

  it("keeps a bad result as its reason, never as what the provider said", async () => {
    const server = await fake((request) => (request.path.endsWith("/models") ? { body: { data: [] } } : { status: 404, body: { error: MARKER } }));
    const { run, view } = await withLocalModel(server);

    expect(await run("test")).toMatchObject({ ok: false, kept: true, message: "The AI service did not recognise the model or the address. Check both in Settings." });

    const shown = await view();
    expect(shown.info["test"]).toEqual({ ok: false, at: "2026-12-27T18:00:00.000Z", message: "The AI service did not recognise the model or the address. Check both in Settings." });
    expect(JSON.stringify(shown)).not.toContain(MARKER);
  });

  it("is forgotten when anything that was tested changes, and does not come back", async () => {
    const server = await fake(localReply());
    for (const change of [{ model: "house-small" }, { thinking: "off" }, { creativity: "precise" }, { timeout_seconds: 30 }, { address: `${server.url}/v1` }]) {
      const { run, save, view } = await withLocalModel(server);
      await run("test");
      const before = (await view()).values;
      await save(change);
      expect((await view()).info["test"], JSON.stringify(change)).toBeUndefined();
      await save(Object.fromEntries(Object.keys(change).map((name) => [name, before[name] ?? ""])));
      expect((await view()).info["test"], JSON.stringify(change)).toBeUndefined();
    }
  });

  it("is kept through changes to what was not tested", async () => {
    const server = await fake(localReply());
    const { run, save, view } = await withLocalModel(server);
    await run("test");
    await save({ monthly_request_limit: 50, guidance: "Short and kind.", only_promise_from_facts: false, enabled: true });
    expect((await view()).info["test"]).toMatchObject({ ok: true });
  });

  it("is forgotten when the key is replaced or removed", async () => {
    const server = await fake(localReply());
    for (const api_key of [NEXT_KEY, null]) {
      const { run, save, view } = await aiHarness({ transport: hostedTransport(HOSTED, server) });
      await save({ provider: "openai-compatible", address: `${HOSTED}/v1`, model: "gemma4" }, { api_key: AI_KEY });
      await run("test");
      expect((await view()).info["test"]).toMatchObject({ ok: true });
      await save({}, { api_key });
      expect((await view()).info["test"]).toBeUndefined();
    }
  });

  it("does not keep a result that arrives after the owner changed what was tested", async () => {
    const server = await fake(localReply());
    const harness = await withLocalModel(server);
    harness.beforeSend.run = async () => {
      harness.beforeSend.run = undefined;
      await harness.save({ model: "house-small" });
    };

    expect(await harness.run("test")).toMatchObject({ ok: true, kept: false, changed: true });

    const { values, info } = await harness.view();
    expect(values["model"]).toBe("house-small");
    expect(values["last_test"]).toBeUndefined();
    expect(info["test"]).toBeUndefined();
  });

  it("does not keep a result that arrives after the key was replaced", async () => {
    const server = await fake(localReply());
    const harness = await aiHarness();
    const hosted = hostedTransport(HOSTED, server);
    const replacing = await aiHarness({
      store: harness.store,
      transport: { ...hosted, send: async (request) => { await harness.save({}, { api_key: NEXT_KEY }); return hosted.send!(request); } }
    });
    await harness.save({ provider: "openai-compatible", address: `${HOSTED}/v1`, model: "gemma4" }, { api_key: AI_KEY });

    expect(await replacing.run("test")).toMatchObject({ ok: true, kept: false, changed: true });

    expect(server.requests[0]!.headers.authorization).toBe(`Bearer ${AI_KEY}`);
    expect((await replacing.view()).info["test"]).toBeUndefined();
  });

  it("writes nothing at all when there is no result to keep", async () => {
    const { run, store, save } = await aiHarness();
    await save({ provider: "openai-compatible" });
    const saves = store.saves;
    expect(await run("test")).toMatchObject({ ok: false, kept: false, message: "This AI service needs an address. Add one in Settings." });
    expect(store.saves).toBe(saves);
  });
});

describe("Try it", () => {
  const withLocalModel = async (server: Parameters<typeof localModel>[0]) => {
    const harness = await localModel(server);
    await harness.save({ enabled: true });
    return harness;
  };
  const guest = { first_name: "Sam", visits: 9, days_since_last_visit: 41, reward: "Free Coffee", reward_remaining: 1, reward_unit: "visits" };

  it("writes one sample for a made-up guest through the saved settings, with the fixed notice", async () => {
    const server = await fake(localReply(() => ({
      subject: "We miss you, Sam",
      body: "Hi Sam,\n\nIt has been 41 days since your last visit. You are 1 visit away from your Free Coffee.\n\nExample Bistro"
    })));
    const { run, view, save } = await withLocalModel(server);
    await save({ guidance: "Short and kind." });

    const sample = await run("try") as Record<string, unknown>;

    expect(sample).toMatchObject({
      subject: "We miss you, Sam",
      notice: "Read this before sending. The app catches only some made-up amounts and links.",
      guest,
      restaurant: "Example Bistro",
      stamp: (await view()).info["stamp"]
    });
    expect(String(sample["body"])).toContain("Hi Sam,");
    expect(Array.isArray(sample["mentions"])).toBe(true);
    const sent = JSON.stringify(server.bodies()[0]);
    expect(sent).toContain("Short and kind.");
    expect(sent).toContain("Example Bistro");
    expect((await view()).values).not.toHaveProperty("sample");
  });

  it("writes nothing while AI is switched off", async () => {
    const server = await fake(localReply());
    const { run, save } = await withLocalModel(server);
    await save({ enabled: false });
    expect(await refusal(run("try", {}))).toEqual({ message: "AI drafting is switched off. Turn it on in Settings to use it.", code: "ai_off" });
    expect(server.requests).toHaveLength(0);
  });

  it("counts as a test in usage, never as a guest message", async () => {
    const server = await fake(localReply(() => ({ subject: "Hello Sam", body: "Hi Sam, come back soon.\n\nExample Bistro" })));
    const { run, view } = await withLocalModel(server);

    await run("try", {});
    await run("test");

    expect((await view()).info["usage"]).toEqual({
      rows: [{ period: "2026-12", task: "connection_test", requests: 2, failed: 0, unsettled: 0, input_tokens: 240, output_tokens: 60, unreported_requests: 0 }],
      this_month: 2
    });
  });

  it("says why when the draft is thrown away, and shows none of it", async () => {
    const server = await fake(localReply(() => ({ subject: "Hello Sam", body: `Hi Sam, enjoy 50% off at https://deals.example.test ${MARKER}` })));
    const { run } = await withLocalModel(server);
    const { message, code } = await refusal(run("try", {}));
    expect(code).toMatch(/^ai_draft_/);
    expect(message).not.toContain(MARKER);
  });

  it("throws the sample away when settings changed while it was being written", async () => {
    const server = await fake(localReply(() => ({ subject: "Hello Sam", body: "Hi Sam, come back soon.\n\nExample Bistro" })));
    const harness = await withLocalModel(server);
    harness.beforeSend.run = async () => {
      harness.beforeSend.run = undefined;
      await harness.save({ guidance: "Formal, please." });
    };
    expect(await refusal(harness.run("try", {}))).toEqual({
      message: "Your settings changed while this was being written, so it was thrown away. Try it again.",
      code: "ai_settings_changed"
    });
  });

  it("takes nothing from the browser: the guest and the restaurant are made up here", async () => {
    const server = await fake(localReply());
    const { run } = await withLocalModel(server);
    for (const input of [{ restaurant_name: "Harbor Noodle House" }, { note: "20% off" }, { first_name: "Dana" }]) {
      await expect(run("try", input)).rejects.toBeInstanceOf(SettingsError);
    }
    expect(server.requests).toHaveLength(0);
  });

  it("stops at the monthly limit with the limit's own sentence", async () => {
    const server = await fake(localReply());
    const { run, save } = await withLocalModel(server);
    await save({ monthly_request_limit: 1 });
    await run("test");
    expect(await refusal(run("try", {}))).toMatchObject({ code: "ai_monthly_limit" });
    expect(server.requests).toHaveLength(1);
  });
});

describe("what the screen is told", () => {
  it("has the facts for the saved choice and for every card, worked out on the server", async () => {
    const { view, save } = await aiHarness();
    await save({ provider: "mistral" });
    const { info } = await view();
    const cards = info["cards"] as Record<string, { key: string; available: boolean; default_timeout_seconds: number; thinking: boolean; flow: { destination: string } }>;

    expect(Object.keys(cards)).toEqual(["local", "lm-studio", "openai-compatible", "anthropic", "mistral"]);
    expect(cards["local"]).toMatchObject({ key: "none", available: true, default_timeout_seconds: 180, thinking: true, default_address: "http://localhost:11434" });
    expect(cards["anthropic"]).toMatchObject({ key: "required", default_timeout_seconds: 60, thinking: false });
    expect(cards["anthropic"]!.flow.destination).toBe("Sent to Anthropic at api.anthropic.com, outside your network.");
    expect(info["flow"]).toMatchObject({ destination: "Sent to Mistral, a company in France, at api.mistral.ai, outside your network." });
    expect(info["private_addresses"]).toBe(true);
    expect(info["default_timeout_seconds"]).toBe(60);
    expect(info["guidance"]).toMatchObject({ limit: 2000 });
    expect(JSON.stringify(info)).not.toContain("daily note");
  });

  it("marks the local cards unavailable, and why, where the server has them switched off", async () => {
    const { view } = await aiHarness({ allowPrivate: false });
    const { info } = await view();
    const cards = info["cards"] as Record<string, { available: boolean; flow: { destination: string } }>;
    expect(cards["local"]!.available).toBe(false);
    expect(cards["lm-studio"]!.available).toBe(false);
    expect(cards["openai-compatible"]!.available).toBe(true);
    expect(info["private_addresses"]).toBe(false);
  });

  it("follows the typed address: an OpenAI-compatible server on the owner's network waits longer", async () => {
    const { view, save } = await aiHarness();
    await save({ provider: "openai-compatible", address: "http://192.168.1.20:8080/v1" });
    expect((await view()).info).toMatchObject({ default_timeout_seconds: 180, flow: { address_on_own_network: true, host: "192.168.1.20" } });
    await save({ address: `${HOSTED}/v1` });
    expect((await view()).info).toMatchObject({ default_timeout_seconds: 60, flow: { address_on_own_network: false, host: "ai.example.test" } });
  });

  it("reports tokens only when the provider did, and still loads when usage cannot be read", async () => {
    const server = await fake(localReply(undefined, null));
    const { run, view, ledger } = await withLocalModel(server);
    await run("test");
    expect(((await view()).info["usage"] as { rows: unknown[] }).rows).toEqual([
      { period: "2026-12", task: "connection_test", requests: 1, failed: 0, unsettled: 0, input_tokens: "not_reported", output_tokens: "not_reported", unreported_requests: 1 }
    ]);
    ledger.broken = true;
    expect((await view()).info["usage"]).toEqual({ unavailable: true });
  });
});
