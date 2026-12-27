import { describe, expect, it } from "vitest";
import * as library from "@loyalty-interchange/server";
import { createAiProvider } from "../../packages/server/src/ai/provider.js";
import { type AiProvider } from "../../packages/server/src/ai/types.js";
import { KEY, MARKER, anthropicAnswer, ask, hostedTransport, kindOf, shape, shapeAsJson, useFakes, type FakeAi } from "./ai-fake-provider.js";

const ANTHROPIC = "https://api.anthropic.com";
const fake = useFakes();

function anthropic(server: FakeAi, model: string | undefined = "claude-opus-5-6", apiKey: string | undefined = KEY, extra: Record<string, unknown> = {}): AiProvider {
  return createAiProvider({ provider: "anthropic", ...(model ? { model } : {}), ...extra }, { ...(apiKey ? { apiKey } : {}), transport: hostedTransport(ANTHROPIC, server) });
}

describe("Anthropic client", () => {
  it("sends one Messages request and reads the last text block", async () => {
    const server = await fake(() => ({ body: anthropicAnswer() }));
    const provider = anthropic(server);
    expect(provider).toMatchObject({ kind: "anthropic", host: "api.anthropic.com", model: "claude-opus-5-6", timeoutMs: 60_000 });
    const answer = await provider.generate(ask);
    expect(answer).toEqual({ text: "Hello there.", finish: "done", inputTokens: 21, outputTokens: 7 });
    const [request] = server.requests;
    expect(request).toMatchObject({ method: "POST", path: "/v1/messages" });
    expect(request?.headers["x-api-key"]).toBe(KEY);
    expect(request?.headers["anthropic-version"]).toBe("2026-10-21");
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(server.bodies()[0]).toEqual({
      model: "claude-opus-5-6",
      max_tokens: 16000,
      system: "You are terse.",
      messages: [{ role: "user", content: "Say hello." }]
    });
  });

  it("asks for JSON through output_config and gives the model no tools", async () => {
    const server = await fake(() => ({ body: anthropicAnswer() }));
    await anthropic(server).generate({ ...ask, format: shape });
    const body = server.bodies()[0]!;
    expect(body["output_config"]).toEqual({ format: { type: "json_schema", schema: shapeAsJson } });
    expect(body["max_tokens"]).toBe(16000);
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "output_config", "system"]);
  });

  it("sends no thinking or sampling settings, because current models refuse them", async () => {
    const server = await fake(() => ({ body: anthropicAnswer() }));
    await anthropic(server, "claude-opus-5-6", KEY, { thinking: "off", creativity: "expressive" }).generate(ask);
    await anthropic(server, "claude-opus-5-6", KEY, { thinking: "automatic", creativity: "precise" }).generate(ask);
    for (const body of server.bodies()) expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "system"]);
  });

  it.each([
    ["refusal", "refused"],
    ["max_tokens", "cut_off"],
    ["model_context_window_exceeded", "cut_off"],
    ["schema_enforcement_failed", "schema_failed"]
  ])("reports stop reason %s as %s", async (stopReason, finish) => {
    const server = await fake(() => ({ body: anthropicAnswer({ stop_reason: stopReason, content: [] }) }));
    expect((await anthropic(server).generate(ask)).finish).toBe(finish);
  });

  it("says tokens were not reported instead of counting zero", async () => {
    const server = await fake(() => ({ body: anthropicAnswer({ usage: undefined }) }));
    expect(await anthropic(server).generate(ask)).toMatchObject({ inputTokens: "not_reported", outputTokens: "not_reported" });
  });

  it.each([
    [401, "wrong_key"],
    [403, "not_allowed"],
    [404, "not_found"],
    [429, "rate_limited"],
    [529, "busy"],
    [400, "rejected"],
    [500, "service_error"]
  ])("maps HTTP %i to %s without repeating what the provider said", async (status, kind) => {
    const server = await fake(() => ({ status, body: { type: "error", error: { type: "some_error", message: MARKER } } }));
    expect(await kindOf(anthropic(server).generate(ask))).toBe(kind);
  });

  it("gives up after the timeout the owner set, or the one asked for", async () => {
    const server = await fake(() => ({ hang: true }));
    expect(await kindOf(anthropic(server).generate({ ...ask, timeoutMs: 60 }))).toBe("timeout");
    expect(anthropic(server, "claude-opus-5-6", KEY, { timeoutSeconds: 25 }).timeoutMs).toBe(25_000);
  });

  it("stops when the caller cancels", async () => {
    const server = await fake(() => ({ hang: true }));
    const controller = new AbortController();
    const pending = kindOf(anthropic(server).generate({ ...ask, signal: controller.signal }));
    setTimeout(() => controller.abort(), 30);
    expect(await pending).toBe("cancelled");
    expect(await kindOf(anthropic(server).generate({ ...ask, signal: controller.signal }))).toBe("cancelled");
  });

  it.each([
    ["a page that is not JSON", `<html>${MARKER}</html>`],
    ["JSON of the wrong shape", { note: MARKER }],
    ["an answer with no text", anthropicAnswer({ content: [{ type: "thinking", thinking: MARKER }] })],
    ["a stop reason it does not know", anthropicAnswer({ stop_reason: 7 })]
  ])("treats %s as an unusable answer", async (_label, body) => {
    const server = await fake(() => ({ body }));
    expect(await kindOf(anthropic(server).generate(ask))).toBe("malformed");
  });

  it("treats a connection dropped mid-answer as an unusable answer", async () => {
    const server = await fake(() => ({ cutOff: true, body: anthropicAnswer() }));
    expect(await kindOf(anthropic(server).generate(ask))).toBe("malformed");
  });

  it("refuses an answer too large to be a real one", async () => {
    const server = await fake(() => ({ body: anthropicAnswer({ padding: "x".repeat(2_100_000) }) }));
    expect(await kindOf(anthropic(server).generate(ask))).toBe("malformed");
  });

  it("does not follow a redirect, so the key never reaches another host", async () => {
    const elsewhere = await fake(() => ({ body: anthropicAnswer() }));
    const server = await fake(() => ({ status: 307, headers: { location: `${elsewhere.url}/v1/messages` }, body: "" }));
    expect(await kindOf(anthropic(server).generate(ask))).toBe("redirected");
    expect(server.requests).toHaveLength(1);
    expect(elsewhere.requests).toHaveLength(0);
  });

  it("needs a key and a model the owner chose before anything is sent", async () => {
    const server = await fake(() => ({ body: anthropicAnswer() }));
    expect(await kindOf(anthropic(server, "claude-opus-5-6", "").generate(ask))).toBe("no_key");
    expect(await kindOf(anthropic(server, "").generate(ask))).toBe("no_model");
    expect(await kindOf(anthropic(server, "   ").generate(ask))).toBe("no_model");
    expect(server.requests).toHaveLength(0);
  });

  it("has no model chosen in advance and no built-in list", () => {
    expect(Object.keys(library).filter((name) => /DEFAULT_MODEL|BUILT_IN_MODELS/.test(name))).toEqual([]);
  });

  it("lists models live, and cannot list them without a key", async () => {
    const server = await fake(() => ({
      body: {
        data: [
          { type: "model", id: "claude-opus-5-6", display_name: "Claude Opus 5.6" },
          { type: "model", id: "claude-haiku-5-5" },
          { type: "model", display_name: "no id" }
        ],
        has_more: false
      }
    }));
    expect(await anthropic(server, "").listModels()).toEqual({
      models: [
        { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
        { id: "claude-haiku-5-5", name: "claude-haiku-5-5" }
      ]
    });
    expect(server.requests[0]).toMatchObject({ method: "GET", path: "/v1/models?limit=1000" });
    expect(server.requests[0]?.headers["x-api-key"]).toBe(KEY);

    expect(await kindOf(anthropic(server, "", "").listModels())).toBe("no_key");
    expect(server.requests).toHaveLength(1);
  });

  it("says so when the list is empty or cannot be read", async () => {
    const empty = await fake(() => ({ body: { data: [], has_more: false } }));
    expect(await kindOf(anthropic(empty).listModels())).toBe("no_models");
    const unreadable = await fake(() => ({ body: { models: MARKER } }));
    expect(await kindOf(anthropic(unreadable).listModels())).toBe("malformed");
  });
});
