import { describe, expect, it } from "vitest";
import {
  AI_TIMEOUT_SECONDS,
  AiError,
  aiConnectionFingerprint,
  aiCurrentTest,
  aiTemperature,
  aiTestToSave,
  aiTimeoutMs,
  aiTimeoutSecondsToStore,
  createAiProvider,
  generateAiText,
  testAiConnection,
  type AiProvider,
  type AiSettings
} from "@loyalty-interchange/server";
import { KEY, MARKER, anthropicAnswer, ask, chatAnswer, hostedTransport, kindOf, noNetwork, useFakes, type FakeAi } from "./ai-fake-provider.js";

const fake = useFakes();
const local = (server: FakeAi, extra: Record<string, unknown> = {}): AiProvider =>
  createAiProvider({ provider: "local", address: server.url, model: "gemma4", ...extra }, { allowPrivateNetworks: true, transport: { resolver: noNetwork.resolver } });
const hosted = (server: FakeAi): AiProvider =>
  createAiProvider({ provider: "openai-compatible", address: "https://ai.example.test/v1", model: "house-model-1" }, { apiKey: KEY, transport: hostedTransport("https://ai.example.test", server) });

describe("timeout", () => {
  it("waits longer by default for the owner's own hardware than for a hosted service", () => {
    expect(AI_TIMEOUT_SECONDS).toEqual({ shortest: 5, longest: 600, ownHardware: 180, hosted: 60 });
    expect(aiTimeoutMs({ provider: "local" })).toBe(180_000);
    expect(aiTimeoutMs({ provider: "lm-studio" })).toBe(180_000);
    expect(aiTimeoutMs({ provider: "openai-compatible", address: "http://192.168.1.20:8080/v1" })).toBe(180_000);
    expect(aiTimeoutMs({ provider: "openai-compatible", address: "https://ai.example.test/v1" })).toBe(60_000);
    expect(aiTimeoutMs({ provider: "openai-compatible" })).toBe(60_000);
    expect(aiTimeoutMs({ provider: "local", address: "https://models.example.test" })).toBe(60_000);
    expect(aiTimeoutMs({ provider: "anthropic" })).toBe(60_000);
    expect(aiTimeoutMs({ provider: "mistral" })).toBe(60_000);
  });

  it("uses the owner's own number of seconds, kept inside the bounds", () => {
    expect(aiTimeoutMs({ provider: "anthropic", timeoutSeconds: 25 })).toBe(25_000);
    expect(aiTimeoutMs({ provider: "local", timeoutSeconds: 600 })).toBe(600_000);
    expect(aiTimeoutMs({ provider: "local", timeoutSeconds: 9999 })).toBe(600_000);
    expect(aiTimeoutMs({ provider: "local", timeoutSeconds: 1 })).toBe(5_000);
    expect(aiTimeoutMs({ provider: "local", timeoutSeconds: Number.NaN })).toBe(180_000);
  });

  it("reads what the owner typed: empty means the default, anything else must be a whole number in range", () => {
    expect(aiTimeoutSecondsToStore("")).toBeUndefined();
    expect(aiTimeoutSecondsToStore("   ")).toBeUndefined();
    expect(aiTimeoutSecondsToStore(undefined)).toBeUndefined();
    expect(aiTimeoutSecondsToStore(" 45 ")).toBe(45);
    expect(aiTimeoutSecondsToStore(5)).toBe(5);
    expect(aiTimeoutSecondsToStore("600")).toBe(600);
    for (const bad of ["4", "601", "12.5", "ten", "-30", "1e2", 0, 30.5, Number.POSITIVE_INFINITY]) {
      expect(() => aiTimeoutSecondsToStore(bad), String(bad)).toThrowError(
        expect.objectContaining({ kind: "timeout_out_of_range", message: "Set the timeout to a whole number of seconds from 5 to 600, or leave it empty." })
      );
    }
  });
});

describe("creativity", () => {
  it("has three steps, and the middle one leaves the service's own setting alone", () => {
    expect(aiTemperature("openai-compatible", "precise")).toBe(0.2);
    expect(aiTemperature("openai-compatible", "balanced")).toBeUndefined();
    expect(aiTemperature("openai-compatible", undefined)).toBeUndefined();
    expect(aiTemperature("local", "expressive")).toBe(0.9);
    expect(aiTemperature("lm-studio", "expressive")).toBe(0.9);
    expect(aiTemperature("mistral", "expressive")).toBe(0.7);
  });

  it("changes nothing on the wire for Anthropic, which sets its own sampling", () => {
    expect(aiTemperature("anthropic", "precise")).toBeUndefined();
    expect(aiTemperature("anthropic", "expressive")).toBeUndefined();
  });
});

describe("last connection test", () => {
  const settings: AiSettings = { enabled: true, provider: "openai-compatible", address: "https://ai.example.test/v1", model: "house-model-1" };
  const at = new Date("2026-12-27T10:00:00.000Z");

  it("is remembered together with what was tested", () => {
    const passed = aiTestToSave(settings, { ok: true, value: { model: "house-model-1", responseMs: 420 } }, at);
    expect(passed).toEqual({ fingerprint: aiConnectionFingerprint(settings), at: "2026-12-27T10:00:00.000Z", ok: true, model: "house-model-1", responseMs: 420 });
    const failed = aiTestToSave(settings, { ok: false, reason: "wrong_key", message: "anything" }, at);
    expect(failed).toEqual({ fingerprint: aiConnectionFingerprint(settings), at: "2026-12-27T10:00:00.000Z", ok: false, reason: "wrong_key" });
    expect(JSON.stringify([passed, failed])).not.toContain("anything");
  });

  it("is shown while nothing that shapes the request has changed", () => {
    const lastTest = aiTestToSave(settings, { ok: true, value: { model: "house-model-1", responseMs: 420 } }, at);
    expect(aiCurrentTest({ ...settings, lastTest })).toEqual(lastTest);
    expect(aiCurrentTest({ ...settings, address: " https://ai.example.test/v1/ ", lastTest })).toEqual(lastTest);
    expect(aiCurrentTest({ ...settings, thinking: "automatic", timeoutSeconds: 30, creativity: "balanced", lastTest })).toEqual(lastTest);
  });

  it("is ignored once the provider, the address, the model, thinking or creativity changes", () => {
    const lastTest = aiTestToSave(settings, { ok: true, value: { model: "house-model-1", responseMs: 420 } }, at);
    expect(aiCurrentTest(settings)).toBeUndefined();
    expect(aiCurrentTest({ ...settings, provider: "lm-studio", lastTest })).toBeUndefined();
    expect(aiCurrentTest({ ...settings, address: "https://other.example.test/v1", lastTest })).toBeUndefined();
    expect(aiCurrentTest({ ...settings, address: "https://ai.example.test/v2", lastTest })).toBeUndefined();
    expect(aiCurrentTest({ ...settings, model: "house-model-2", lastTest })).toBeUndefined();
    expect(aiCurrentTest({ ...settings, model: undefined, lastTest })).toBeUndefined();
    expect(aiCurrentTest({ ...settings, address: "nonsense", lastTest })).toBeUndefined();
    expect(aiCurrentTest({ ...settings, thinking: "off", lastTest })).toBeUndefined();
    expect(aiCurrentTest({ ...settings, creativity: "expressive", lastTest })).toBeUndefined();
  });

  it("does not depend on an address the fixed providers ignore, and holds no key", () => {
    expect(aiConnectionFingerprint({ provider: "anthropic", address: "ignored", model: "m" })).toBe(aiConnectionFingerprint({ provider: "anthropic", model: " m " }));
    expect(aiConnectionFingerprint({ provider: "local" })).toBe(aiConnectionFingerprint({ provider: "local", address: "http://localhost:11434/" }));
    expect(aiConnectionFingerprint({ provider: "local", address: "nonsense" })).not.toBe(aiConnectionFingerprint({ provider: "local", address: "other nonsense" }));
  });
});

describe("plain text and connection test", () => {
  it("returns the text of a finished answer and fails on anything less", async () => {
    const good = await fake(() => ({ body: chatAnswer() }));
    expect(await generateAiText(local(good), ask)).toBe("Hello there.");
    const cut = await fake(() => ({ body: chatAnswer({ choices: [{ message: { content: "Hel" }, finish_reason: "length" }] }) }));
    expect(await kindOf(generateAiText(local(cut), ask))).toBe("cut_off");
    const refused = await fake(() => ({ body: chatAnswer({}, { refusal: "no" }) }));
    expect(await kindOf(generateAiText(hosted(refused), ask))).toBe("refused");
    const blank = await fake(() => ({ body: chatAnswer({}, { content: "   " }) }));
    expect(await kindOf(generateAiText(local(blank), ask))).toBe("malformed");
  });

  it("reports the model and how long one tiny request took", async () => {
    const server = await fake(() => ({ body: anthropicAnswer({ stop_reason: "max_tokens", content: [] }) }));
    const provider = createAiProvider({ provider: "anthropic", model: "claude-opus-5-6" }, { apiKey: KEY, transport: hostedTransport("https://api.anthropic.com", server) });
    const times = [1000, 1420];
    const result = await testAiConnection(provider, { now: () => times.shift() ?? 0 });
    expect(result).toEqual({ ok: true, value: { model: "claude-opus-5-6", responseMs: 420 } });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.body.length).toBeLessThan(400);
  });

  it("tests with the same thinking and creativity settings a real draft would use", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    await testAiConnection(local(server, { thinking: "off", creativity: "precise" }));
    expect(server.bodies()[0]).toMatchObject({ reasoning_effort: "none", temperature: 0.2 });
  });

  it("gives a model on the owner's own hardware its full timeout to load, not a short one", async () => {
    let waited: number | undefined;
    const slowToLoad: AiProvider = {
      kind: "local",
      model: "gemma4",
      host: "localhost",
      timeoutMs: 180_000,
      listModels: async () => ({ models: [] }),
      generate: async (request) => {
        waited = request.timeoutMs;
        return { text: "OK", finish: "done", inputTokens: 1, outputTokens: 1 };
      }
    };
    expect((await testAiConnection(slowToLoad)).ok).toBe(true);
    expect(waited).toBeUndefined();
    await testAiConnection(slowToLoad, { timeoutMs: 2000 });
    expect(waited).toBe(2000);
  });

  it("gives a plain reason when the test fails", async () => {
    const server = await fake(() => ({ status: 401, body: { error: { message: MARKER } } }));
    const result = await testAiConnection(hosted(server));
    expect(result).toEqual({ ok: false, reason: "wrong_key", message: "The AI service did not accept the API key. Check the key in Settings." });
    const slow = await fake(() => ({ hang: true }));
    expect(await testAiConnection(local(slow), { timeoutMs: 50 })).toMatchObject({
      ok: false,
      reason: "timeout",
      message: "The AI service took too long to answer. Try again, or raise the timeout in Settings."
    });
    expect(new AiError("timeout").message).toContain("raise the timeout");
  });
});
