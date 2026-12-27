import { describe, expect, it } from "vitest";
import { hostedTransport, useFakes, MARKER } from "./ai-fake-provider.js";
import { AI_KEY, NEXT_KEY, aiHarness, localReply, withLocalModel } from "./settings-ai-kit.js";
import { MemoryStore } from "./settings-fixtures.js";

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
