import { describe, expect, it } from "vitest";
import { SettingsError } from "@loyalty-interchange/server";
import { noNetwork, useFakes, MARKER } from "./ai-fake-provider.js";
import { AI_KEY, aiHarness, localReply, withLocalModel, withLocalModel as localModel } from "./settings-ai-kit.js";
import { MemoryStore, OTHER_MASTER, box } from "./settings-fixtures.js";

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
