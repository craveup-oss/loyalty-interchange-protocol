import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
  AI_ANTHROPIC_BUILT_IN_MODELS,
  AiError,
  createAiProvider,
  generateAiText,
  sendAiRequest,
  testAiConnection,
  type AiProvider,
  type AiTransport
} from "@loyalty-interchange/server";
import { hostedTransport, noNetwork, startFakeAi, type FakeAi, type FakeAiReply, type FakeAiRequest } from "./ai-fake-provider.js";

const ANTHROPIC = "https://api.anthropic.com";
const HOSTED = "https://ai.example.test";
const KEY = "test-key-for-fake-server";
const MARKER = "RAW-PROVIDER-TEXT-MUST-NOT-LEAK";
const ask = { system: "You are terse.", prompt: "Say hello." };
const shape = { name: "greeting", schema: Type.Object({ greeting: Type.String() }, { additionalProperties: false }) };

const open: FakeAi[] = [];
async function fake(reply: (request: FakeAiRequest, index: number) => FakeAiReply): Promise<FakeAi> {
  const server = await startFakeAi(reply);
  open.push(server);
  return server;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

const anthropicAnswer = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "msg_fake",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-6",
  content: [
    { type: "thinking", thinking: "" },
    { type: "text", text: "first block" },
    { type: "text", text: "Hello there." }
  ],
  stop_reason: "end_turn",
  usage: { input_tokens: 21, output_tokens: 7 },
  ...overrides
});

const chatAnswer = (overrides: Record<string, unknown> = {}, message: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "chatcmpl-fake",
  object: "chat.completion",
  model: "house-model-1",
  choices: [{ index: 0, message: { role: "assistant", content: "Hello there.", ...message }, finish_reason: "stop" }],
  usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
  ...overrides
});

const ollamaAnswer = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  model: "gemma4",
  message: { role: "assistant", content: "Hello there." },
  done: true,
  done_reason: "stop",
  prompt_eval_count: 11,
  eval_count: 18,
  ...overrides
});

function anthropic(server: FakeAi, model: string | undefined = "claude-opus-5-6", apiKey: string | undefined = KEY): AiProvider {
  return createAiProvider({ provider: "anthropic", ...(model ? { model } : {}) }, { ...(apiKey ? { apiKey } : {}), transport: hostedTransport(ANTHROPIC, server) });
}

function hosted(server: FakeAi, address = `${HOSTED}/v1`, apiKey: string | undefined = KEY, transport?: AiTransport): AiProvider {
  return createAiProvider(
    { provider: "openai-compatible", address, model: "house-model-1" },
    { ...(apiKey ? { apiKey } : {}), transport: transport ?? hostedTransport(HOSTED, server) }
  );
}

function local(server: FakeAi, apiKey?: string): AiProvider {
  return createAiProvider(
    { provider: "local", address: server.url, model: "gemma4" },
    { ...(apiKey ? { apiKey } : {}), allowPrivateNetworks: true, transport: { resolver: noNetwork.resolver } }
  );
}

async function kindOf(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error as object))).not.toContain(MARKER);
    expect((error as Error).cause).toBeUndefined();
    return error instanceof AiError ? error.kind : `other: ${String(error)}`;
  }
  return "no error";
}

describe("Anthropic client", () => {
  it("sends one Messages request and reads the last text block", async () => {
    const server = await fake(() => ({ body: anthropicAnswer() }));
    const answer = await anthropic(server).generate({ ...ask, maxOutputTokens: 900 });
    expect(answer).toEqual({ text: "Hello there.", finish: "done", model: "claude-opus-5-6", inputTokens: 21, outputTokens: 7 });
    const [request] = server.requests;
    expect(request).toMatchObject({ method: "POST", path: "/v1/messages" });
    expect(request?.headers["x-api-key"]).toBe(KEY);
    expect(request?.headers["anthropic-version"]).toBe("2026-10-21");
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(server.bodies()[0]).toEqual({
      model: "claude-opus-5-6",
      max_tokens: 900,
      system: "You are terse.",
      messages: [{ role: "user", content: "Say hello." }]
    });
  });

  it("asks for JSON through output_config and gives the model no tools", async () => {
    const server = await fake(() => ({ body: anthropicAnswer() }));
    await anthropic(server).generate({ ...ask, format: shape });
    const body = server.bodies()[0]!;
    expect(body["output_config"]).toEqual({
      format: {
        type: "json_schema",
        schema: { type: "object", properties: { greeting: { type: "string" } }, required: ["greeting"], additionalProperties: false }
      }
    });
    expect(body["max_tokens"]).toBe(16000);
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "output_config", "system"]);
  });

  it.each([
    ["refusal", "refused"],
    ["max_tokens", "cut_off"],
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

  it("gives up after the timeout", async () => {
    const server = await fake(() => ({ hang: true }));
    expect(await kindOf(anthropic(server).generate({ ...ask, timeoutMs: 60 }))).toBe("timeout");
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

  it("needs a key and a model before anything is sent", async () => {
    const server = await fake(() => ({ body: anthropicAnswer() }));
    expect(await kindOf(anthropic(server, "claude-opus-5-6", "").generate(ask))).toBe("no_key");
    expect(await kindOf(anthropic(server, "").generate(ask))).toBe("no_model");
    expect(server.requests).toHaveLength(0);
  });

  it("lists models live with a key and from a short built-in list without one", async () => {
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
    expect(await anthropic(server).listModels()).toEqual({
      source: "live",
      models: [
        { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
        { id: "claude-haiku-5-5", name: "claude-haiku-5-5" }
      ]
    });
    expect(server.requests[0]).toMatchObject({ method: "GET", path: "/v1/models?limit=1000" });
    expect(server.requests[0]?.headers["x-api-key"]).toBe(KEY);

    expect(await anthropic(server, "claude-opus-5-6", "").listModels()).toEqual({ source: "built_in", models: [...AI_ANTHROPIC_BUILT_IN_MODELS] });
    expect(server.requests).toHaveLength(1);
    expect(AI_ANTHROPIC_BUILT_IN_MODELS.map(({ id }) => id)).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]);
  });

  it("reports a model list it cannot read as unusable", async () => {
    const server = await fake(() => ({ body: { models: MARKER } }));
    expect(await kindOf(anthropic(server).listModels())).toBe("malformed");
  });
});

describe("OpenAI-compatible client", () => {
  it("sends one chat completion with the key as a bearer token", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    const provider = hosted(server);
    expect(provider.host).toBe("ai.example.test");
    expect(await provider.generate({ ...ask, maxOutputTokens: 500 })).toEqual({
      text: "Hello there.",
      finish: "done",
      model: "house-model-1",
      inputTokens: 12,
      outputTokens: 4
    });
    expect(server.requests[0]).toMatchObject({ method: "POST", path: "/v1/chat/completions" });
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(server.bodies()[0]).toEqual({
      model: "house-model-1",
      messages: [
        { role: "system", content: "You are terse." },
        { role: "user", content: "Say hello." }
      ],
      max_completion_tokens: 500
    });
  });

  it("works without a key and then sends no authorization header", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    await hosted(server, `${HOSTED}/v1`, "").generate(ask);
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
    expect(server.bodies()[0]).not.toHaveProperty("max_completion_tokens");
  });

  it.each([
    [HOSTED, "/v1/chat/completions"],
    [`${HOSTED}/`, "/v1/chat/completions"],
    [`${HOSTED}/v1/`, "/v1/chat/completions"],
    [`${HOSTED}/api/v1`, "/api/v1/chat/completions"]
  ])("joins the address %s to %s", async (address, path) => {
    const server = await fake(() => ({ body: chatAnswer() }));
    await hosted(server, address).generate(ask);
    expect(server.requests[0]?.path).toBe(path);
  });

  it("asks for JSON with a strict schema", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    await hosted(server).generate({ ...ask, format: shape });
    expect(server.bodies()[0]?.["response_format"]).toEqual({
      type: "json_schema",
      json_schema: {
        name: "greeting",
        strict: true,
        schema: { type: "object", properties: { greeting: { type: "string" } }, required: ["greeting"], additionalProperties: false }
      }
    });
    expect(server.bodies()[0]).not.toHaveProperty("tools");
  });

  it("reports cut-off and refused answers, and unreported tokens", async () => {
    const cut = await fake(() => ({ body: chatAnswer({ choices: [{ message: { content: "Hel" }, finish_reason: "length" }], usage: null }) }));
    expect(await hosted(cut).generate(ask)).toMatchObject({ finish: "cut_off", inputTokens: "not_reported", outputTokens: "not_reported" });
    const refusal = await fake(() => ({ body: chatAnswer({}, { content: null, refusal: "I cannot help with that." }) }));
    expect((await hosted(refusal).generate(ask)).finish).toBe("refused");
    const filtered = await fake(() => ({ body: chatAnswer({ choices: [{ message: { content: "" }, finish_reason: "content_filter" }] }) }));
    expect((await hosted(filtered).generate(ask)).finish).toBe("refused");
  });

  it.each([
    ["no choices", chatAnswer({ choices: [] })],
    ["a choice with no message", chatAnswer({ choices: [{ finish_reason: "stop" }] })],
    ["content that is not text", chatAnswer({}, { content: [{ type: "text", text: MARKER }] })]
  ])("treats %s as an unusable answer", async (_label, body) => {
    const server = await fake(() => ({ body }));
    expect(await kindOf(hosted(server).generate(ask))).toBe("malformed");
  });

  it("maps a wrong key and a rate limit", async () => {
    const wrong = await fake(() => ({ status: 401, body: { error: { message: MARKER, type: "invalid_request_error", code: "invalid_api_key" } } }));
    expect(await kindOf(hosted(wrong).generate(ask))).toBe("wrong_key");
    const limited = await fake(() => ({ status: 429, body: { error: { message: MARKER } } }));
    expect(await kindOf(hosted(limited).generate(ask))).toBe("rate_limited");
  });

  it("refuses a private or plain-HTTP address before anything is sent", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    for (const address of [`${server.url}/v1`, "https://127.0.0.1/v1", "https://192.168.1.50/v1", "http://ai.example.test/v1"]) {
      expect(() => hosted(server, address)).toThrowError(expect.objectContaining({ kind: "address_not_allowed" }));
    }
    expect(server.requests).toHaveLength(0);
  });

  it("refuses a public name that resolves to a private address", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    const transport = { ...hostedTransport(HOSTED, server), resolver: async () => ["93.184.216.34", "127.0.0.1"] };
    const provider = hosted(server, `${HOSTED}/v1`, KEY, transport);
    expect(await kindOf(provider.generate(ask))).toBe("address_not_allowed");
    expect(await kindOf(provider.listModels())).toBe("address_not_allowed");
    expect(server.requests).toHaveLength(0);
  });

  it("sends only to the public address it checked when the name later turns private", async () => {
    const privateServer = await fake(() => ({ body: chatAnswer() }));
    const address = `${HOSTED}:${new URL(privateServer.url).port}/v1`;
    let lookups = 0;
    const dialled: string[][] = [];
    const provider = createAiProvider(
      { provider: "openai-compatible", address, model: "house-model-1" },
      {
        apiKey: KEY,
        transport: {
          resolver: async () => (lookups++ === 0 ? ["8.8.8.8"] : ["127.0.0.1"]),
          send: async (request) => {
            dialled.push([...request.addresses]);
            return { status: 200, text: JSON.stringify(chatAnswer()) };
          }
        }
      }
    );
    expect((await provider.generate(ask)).text).toBe("Hello there.");
    expect(lookups).toBe(1);
    expect(dialled).toEqual([["8.8.8.8"]]);
    expect(await kindOf(provider.generate(ask))).toBe("address_not_allowed");
    expect(dialled).toHaveLength(1);
    expect(privateServer.requests).toHaveLength(0);
  });

  it("does not follow a redirect with or without a key", async () => {
    const elsewhere = await fake(() => ({ body: chatAnswer() }));
    const server = await fake(() => ({ status: 302, headers: { location: `${elsewhere.url}/v1/chat/completions` }, body: "" }));
    expect(await kindOf(hosted(server).generate(ask))).toBe("redirected");
    expect(await kindOf(hosted(server, `${HOSTED}/v1`, "").generate(ask))).toBe("redirected");
    expect(elsewhere.requests).toHaveLength(0);
  });

  it("lists the models the service reports", async () => {
    const server = await fake(() => ({ body: { object: "list", data: [{ id: "zeta-2", object: "model" }, { id: "alpha-1", object: "model" }, { object: "model" }] } }));
    expect(await hosted(server).listModels()).toEqual({
      source: "live",
      models: [
        { id: "alpha-1", name: "alpha-1" },
        { id: "zeta-2", name: "zeta-2" }
      ]
    });
    expect(server.requests[0]).toMatchObject({ method: "GET", path: "/v1/models" });
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });
});

describe("local model client", () => {
  it("talks to a loopback address over plain HTTP and never sends a key", async () => {
    const server = await fake(() => ({ body: ollamaAnswer() }));
    const provider = local(server, KEY);
    expect(await provider.generate({ ...ask, maxOutputTokens: 300 })).toEqual({
      text: "Hello there.",
      finish: "done",
      model: "gemma4",
      inputTokens: 11,
      outputTokens: 18
    });
    expect(server.requests[0]).toMatchObject({ method: "POST", path: "/api/chat" });
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
    expect(server.requests[0]?.headers["x-api-key"]).toBeUndefined();
    expect(server.requests[0]?.body).not.toContain(KEY);
    expect(server.bodies()[0]).toEqual({
      model: "gemma4",
      messages: [
        { role: "system", content: "You are terse." },
        { role: "user", content: "Say hello." }
      ],
      stream: false,
      options: { num_predict: 300 }
    });
  });

  it("passes the schema as the format and reports a cut-off answer", async () => {
    const server = await fake(() => ({ body: ollamaAnswer({ done_reason: "length", prompt_eval_count: undefined, eval_count: undefined }) }));
    expect(await local(server).generate({ ...ask, format: shape })).toMatchObject({ finish: "cut_off", inputTokens: "not_reported", outputTokens: "not_reported" });
    expect(server.bodies()[0]?.["format"]).toEqual({
      type: "object",
      properties: { greeting: { type: "string" } },
      required: ["greeting"],
      additionalProperties: false
    });
    expect(server.bodies()[0]).not.toHaveProperty("options");
  });

  it("treats an answer with no message as unusable and a missing model as not found", async () => {
    const empty = await fake(() => ({ body: { model: "gemma4", done: true } }));
    expect(await kindOf(local(empty).generate(ask))).toBe("malformed");
    const missing = await fake(() => ({ status: 404, body: { error: MARKER } }));
    expect(await kindOf(local(missing).generate(ask))).toBe("not_found");
  });

  it("says so when nothing is listening", async () => {
    const server = await fake(() => ({ body: ollamaAnswer() }));
    const address = server.url;
    await server.close();
    const provider = createAiProvider({ provider: "local", address, model: "gemma4" }, { allowPrivateNetworks: true });
    expect(await kindOf(provider.generate(ask))).toBe("unreachable");
  });

  it("is switched off unless the server operator allows private networks", async () => {
    const server = await fake(() => ({ body: ollamaAnswer() }));
    for (const options of [undefined, {}, { allowPrivateNetworks: false }]) {
      expect(() => createAiProvider({ provider: "local", address: server.url, model: "gemma4" }, options)).toThrowError(
        expect.objectContaining({ kind: "local_off", message: "Local models are switched off on this server. Choose a hosted AI service instead, or ask whoever runs this server to switch local models on." })
      );
    }
    expect(() => createAiProvider({ provider: "local", address: "http://169.254.169.254", model: "gemma4" }, { allowPrivateNetworks: true })).toThrowError(
      expect.objectContaining({ kind: "address_not_allowed" })
    );
    expect(server.requests).toHaveLength(0);
  });

  it("connects to the address it checked, even when the name changes its answer afterwards", async () => {
    const server = await fake(() => ({ body: ollamaAnswer() }));
    const answers = [["127.0.0.1"], ["169.254.169.254"]];
    let lookups = 0;
    const resolver = async (): Promise<string[]> => answers[Math.min(lookups++, 1)]!;
    const address = `http://kitchen-pc.local:${new URL(server.url).port}`;
    const provider = createAiProvider({ provider: "local", address, model: "gemma4" }, { allowPrivateNetworks: true, transport: { resolver } });

    expect((await provider.generate(ask)).text).toBe("Hello there.");
    expect(lookups).toBe(1);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.headers.host).toBe(new URL(address).host);

    expect(await kindOf(provider.generate(ask))).toBe("address_not_allowed");
    expect(server.requests).toHaveLength(1);
  });

  it("does not follow a redirect off the owner's network", async () => {
    const server = await fake(() => ({ status: 301, headers: { location: "https://elsewhere.example.test/api/chat" }, body: "" }));
    expect(await kindOf(local(server).generate(ask))).toBe("redirected");
  });

  it("lists installed models", async () => {
    const server = await fake(() => ({ body: { models: [{ name: "gemma4", model: "gemma4" }, { name: "llama-small" }, { size: 1 }] } }));
    expect(await local(server).listModels()).toEqual({
      source: "live",
      models: [
        { id: "gemma4", name: "gemma4" },
        { id: "llama-small", name: "llama-small" }
      ]
    });
    expect(server.requests[0]).toMatchObject({ method: "GET", path: "/api/tags" });
  });
});

describe("request sender", () => {
  const wire = (url: string, addresses: string[]): Parameters<typeof sendAiRequest>[0] => ({
    url: new URL(url),
    addresses,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(2000)
  });

  it("dials the given address and never looks the name up itself", async () => {
    const server = await fake(() => ({ body: { ok: true } }));
    const port = new URL(server.url).port;
    const response = await sendAiRequest(wire(`http://never-looked-up.example.test:${port}/v1/x?y=1`, ["127.0.0.1"]));
    expect(response).toEqual({ status: 200, text: '{"ok":true}' });
    expect(server.requests[0]).toMatchObject({ method: "POST", path: "/v1/x?y=1", body: "{}" });
    expect(server.requests[0]?.headers.host).toBe(`never-looked-up.example.test:${port}`);
  });

  it("has nowhere to go without a checked address", async () => {
    const server = await fake(() => ({ body: {} }));
    const port = new URL(server.url).port;
    await expect(sendAiRequest(wire(`http://never-looked-up.example.test:${port}/`, []))).rejects.toThrow();
    expect(server.requests).toHaveLength(0);
  });

  it("does not read the body of a failed answer", async () => {
    const server = await fake(() => ({ status: 500, body: MARKER }));
    expect(await sendAiRequest(wire(`${server.url}/`, ["127.0.0.1"]))).toEqual({ status: 500, text: "" });
  });
});

describe("plain text and connection test", () => {
  it("returns the text of a finished answer and fails on anything less", async () => {
    const good = await fake(() => ({ body: ollamaAnswer() }));
    expect(await generateAiText(local(good), ask)).toBe("Hello there.");
    const cut = await fake(() => ({ body: ollamaAnswer({ done_reason: "length" }) }));
    expect(await kindOf(generateAiText(local(cut), ask))).toBe("cut_off");
    const refused = await fake(() => ({ body: chatAnswer({}, { refusal: "no" }) }));
    expect(await kindOf(generateAiText(hosted(refused), ask))).toBe("refused");
    const blank = await fake(() => ({ body: ollamaAnswer({ message: { role: "assistant", content: "   " } }) }));
    expect(await kindOf(generateAiText(local(blank), ask))).toBe("malformed");
  });

  it("reports the model and how long one tiny request took", async () => {
    const server = await fake(() => ({ body: anthropicAnswer({ stop_reason: "max_tokens", content: [] }) }));
    const times = [1000, 1420];
    const result = await testAiConnection(anthropic(server), { now: () => times.shift() ?? 0 });
    expect(result).toEqual({ ok: true, value: { model: "claude-opus-5-6", responseMs: 420 } });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.body.length).toBeLessThan(400);
  });

  it("gives a plain reason when the test fails", async () => {
    const server = await fake(() => ({ status: 401, body: { error: { message: MARKER } } }));
    const result = await testAiConnection(hosted(server));
    expect(result).toEqual({ ok: false, reason: "wrong_key", message: "The AI service did not accept the API key. Check the key in Settings." });
    const slow = await fake(() => ({ hang: true }));
    expect(await testAiConnection(local(slow), { timeoutMs: 50 })).toMatchObject({ ok: false, reason: "timeout" });
  });
});
