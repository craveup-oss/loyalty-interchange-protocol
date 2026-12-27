import { describe, expect, it } from "vitest";
import { createAiProvider } from "../../packages/server/src/ai/provider.js";
import { type AiProvider, type AiTransport } from "../../packages/server/src/ai/types.js";
import { KEY, MARKER, ask, chatAnswer, hostedTransport, kindOf, shape, shapeAsJson, useFakes, type FakeAi } from "./ai-fake-provider.js";

const HOSTED = "https://ai.example.test";
const MISTRAL = "https://api.mistral.ai";
const fake = useFakes();
const messages = [
  { role: "system", content: "You are terse." },
  { role: "user", content: "Say hello." }
];

function hosted(server: FakeAi, address = `${HOSTED}/v1`, apiKey: string | undefined = KEY, transport?: AiTransport, extra: Record<string, unknown> = {}): AiProvider {
  return createAiProvider(
    { provider: "openai-compatible", address, model: "house-model-1", ...extra },
    { ...(apiKey ? { apiKey } : {}), transport: transport ?? hostedTransport(HOSTED, server) }
  );
}

function mistral(server: FakeAi, extra: Record<string, unknown> = {}, apiKey: string | undefined = KEY): AiProvider {
  return createAiProvider({ provider: "mistral", model: "mistral-small-latest", ...extra }, { ...(apiKey ? { apiKey } : {}), transport: hostedTransport(MISTRAL, server) });
}

describe("OpenAI-compatible client", () => {
  it("sends one chat completion with the key as a bearer token", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    const provider = hosted(server);
    expect(provider).toMatchObject({ kind: "openai-compatible", host: "ai.example.test", timeoutMs: 60_000 });
    expect(await provider.generate(ask)).toEqual({
      text: "Hello there.",
      finish: "done",
      inputTokens: 12,
      outputTokens: 4
    });
    expect(server.requests[0]).toMatchObject({ method: "POST", path: "/v1/chat/completions" });
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(server.bodies()[0]).toEqual({ model: "house-model-1", messages });
  });

  it("works without a key and then sends no authorization header", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    await hosted(server, `${HOSTED}/v1`, "").generate(ask);
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
    expect(server.bodies()[0]).toEqual({ model: "house-model-1", messages });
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
    expect(server.bodies()[0]?.["response_format"]).toEqual({ type: "json_schema", json_schema: { name: "greeting", strict: true, schema: shapeAsJson } });
    expect(server.bodies()[0]).not.toHaveProperty("tools");
  });

  it("sends nothing about thinking on Automatic, and asks for none when it is Off", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    await hosted(server, undefined, KEY, undefined, { thinking: "automatic" }).generate(ask);
    await hosted(server, undefined, KEY, undefined, { thinking: "off" }).generate(ask);
    expect(server.bodies()[0]).toEqual({ model: "house-model-1", messages });
    expect(server.bodies()[1]).toEqual({ model: "house-model-1", messages, reasoning_effort: "none" });
  });

  it("maps the three creativity steps to a temperature, leaving the middle step to the service", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    for (const creativity of ["precise", "balanced", "expressive"]) await hosted(server, undefined, KEY, undefined, { creativity }).generate(ask);
    expect(server.bodies().map((body) => body["temperature"])).toEqual([0.2, undefined, 0.9]);
  });

  it("drops a thinking block a model wrote into its answer", async () => {
    const server = await fake(() => ({ body: chatAnswer({}, { content: `<think>\n${MARKER}\n</think>\n\nHello there.`, reasoning_content: MARKER }) }));
    expect((await hosted(server).generate(ask)).text).toBe("Hello there.");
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
    ["content that is not text", chatAnswer({}, { content: { nested: MARKER } })],
    ["content pieces with no text among them", chatAnswer({}, { content: [{ type: "thinking", thinking: [{ type: "text", text: MARKER }] }] })]
  ])("treats %s as an unusable answer", async (_label, body) => {
    const server = await fake(() => ({ body }));
    expect(await kindOf(hosted(server).generate(ask))).toBe("malformed");
  });

  it("maps a wrong key, a rate limit and a request the service will not take", async () => {
    const wrong = await fake(() => ({ status: 401, body: { error: { message: MARKER, type: "invalid_request_error", code: "invalid_api_key" } } }));
    expect(await kindOf(hosted(wrong).generate(ask))).toBe("wrong_key");
    const limited = await fake(() => ({ status: 429, body: { error: { message: MARKER } } }));
    expect(await kindOf(hosted(limited).generate(ask))).toBe("rate_limited");
    const strict = await fake(() => ({ status: 400, body: { error: { message: MARKER } } }));
    await expect(hosted(strict, undefined, KEY, undefined, { thinking: "off" }).generate(ask)).rejects.toMatchObject({
      kind: "rejected",
      message: "The AI service did not accept the request. Set Thinking to Automatic and Creativity to the middle step, or try a different model."
    });
  });

  it("refuses the owner's own network and plain HTTP where the server operator has not allowed them", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    for (const address of [`${server.url}/v1`, "https://127.0.0.1/v1", "https://192.168.1.50/v1"]) {
      expect(() => hosted(server, address)).toThrowError(expect.objectContaining({ kind: "local_off" }));
    }
    expect(() => hosted(server, "http://ai.example.test/v1")).toThrowError(expect.objectContaining({ kind: "address_not_allowed" }));
    expect(server.requests).toHaveLength(0);
  });

  it("reaches a server on the owner's own network once the operator allows it, and still never a metadata address", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    const options = { apiKey: KEY, allowPrivateNetworks: true, transport: { resolver: async () => ["127.0.0.1"] } };
    const own = createAiProvider({ provider: "openai-compatible", address: `${server.url}/v1`, model: "house-model-1" }, options);
    expect(own.timeoutMs).toBe(180_000);
    expect((await own.generate(ask)).text).toBe("Hello there.");
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);

    const named = createAiProvider({ provider: "openai-compatible", address: `http://kitchen-pc.local:${new URL(server.url).port}`, model: "house-model-1" }, options);
    expect((await named.generate(ask)).text).toBe("Hello there.");

    expect(() => createAiProvider({ provider: "openai-compatible", address: "http://169.254.169.254/v1", model: "m" }, options)).toThrowError(
      expect.objectContaining({ kind: "address_not_allowed" })
    );
    const rebound = createAiProvider(
      { provider: "openai-compatible", address: "http://kitchen-pc.local:8080", model: "m" },
      { ...options, transport: { resolver: async () => ["169.254.169.254"], send: () => Promise.reject(new Error("must not be sent")) } }
    );
    expect(await kindOf(rebound.generate(ask))).toBe("address_not_allowed");
    expect(server.requests).toHaveLength(2);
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

  it("lists the models the service reports, in order, and says so when there are none", async () => {
    const server = await fake(() => ({ body: { object: "list", data: [{ id: "zeta-2", object: "model" }, { id: "alpha-1", object: "model" }, { object: "model" }] } }));
    expect(await hosted(server).listModels()).toEqual({
      models: [
        { id: "alpha-1", name: "alpha-1" },
        { id: "zeta-2", name: "zeta-2" }
      ]
    });
    expect(server.requests[0]).toMatchObject({ method: "GET", path: "/v1/models" });
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    const empty = await fake(() => ({ body: { object: "list", data: [] } }));
    expect(await kindOf(hosted(empty).listModels())).toBe("no_models");
    const unreadable = await fake(() => ({ body: { data: MARKER } }));
    expect(await kindOf(hosted(unreadable).listModels())).toBe("malformed");
  });
});

describe("Mistral client", () => {
  it("always goes to Mistral's own address with the key, using its name for the answer limit", async () => {
    const server = await fake(() => ({ body: chatAnswer({ model: "mistral-small-latest" }) }));
    const provider = createAiProvider(
      { provider: "mistral", address: "https://elsewhere.example.test", model: "mistral-small-latest" },
      { apiKey: KEY, allowPrivateNetworks: true, transport: hostedTransport(MISTRAL, server) }
    );
    expect(provider).toMatchObject({ kind: "mistral", host: "api.mistral.ai", timeoutMs: 60_000 });
    expect(await provider.generate(ask)).toMatchObject({ text: "Hello there.", finish: "done", inputTokens: 12, outputTokens: 4 });
    expect(server.requests[0]).toMatchObject({ method: "POST", path: "/v1/chat/completions" });
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(server.bodies()[0]).toEqual({ model: "mistral-small-latest", messages });
  });

  it("needs a key before anything is sent", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    expect(await kindOf(mistral(server, {}, "").generate(ask))).toBe("no_key");
    expect(await kindOf(mistral(server, {}, "").listModels())).toBe("no_key");
    expect(await kindOf(mistral(server, { model: "" }).generate(ask))).toBe("no_model");
    expect(server.requests).toHaveLength(0);
  });

  it("reads an answer that comes in pieces and leaves the thinking out", async () => {
    const content = [
      { type: "thinking", thinking: [{ type: "text", text: MARKER }] },
      { type: "text", text: "Hello " },
      { type: "text", text: "there." }
    ];
    const server = await fake(() => ({ body: chatAnswer({}, { content }) }));
    expect((await mistral(server).generate(ask)).text).toBe("Hello there.");
  });

  it("asks for JSON, no thinking and a temperature inside Mistral's range", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    await mistral(server, { thinking: "off", creativity: "expressive" }).generate({ ...ask, format: shape });
    await mistral(server, { creativity: "precise" }).generate(ask);
    expect(server.bodies()[0]).toEqual({
      model: "mistral-small-latest",
      messages,
      response_format: { type: "json_schema", json_schema: { name: "greeting", strict: true, schema: shapeAsJson } },
      reasoning_effort: "none",
      temperature: 0.7
    });
    expect(server.bodies()[1]).toEqual({ model: "mistral-small-latest", messages, temperature: 0.1 });
  });

  it("reports Mistral's own ways of stopping", async () => {
    const tooLong = await fake(() => ({ body: chatAnswer({ choices: [{ message: { content: "Hel" }, finish_reason: "model_length" }] }) }));
    expect((await mistral(tooLong).generate(ask)).finish).toBe("cut_off");
    const failed = await fake(() => ({ body: chatAnswer({ choices: [{ message: { content: MARKER }, finish_reason: "error" }] }) }));
    expect(await kindOf(mistral(failed).generate(ask))).toBe("service_error");
    const invalid = await fake(() => ({ status: 422, body: { detail: [{ msg: MARKER }] } }));
    expect(await kindOf(mistral(invalid).generate(ask))).toBe("rejected");
  });

  it("lists the models that can chat, whichever of Mistral's two list shapes comes back", async () => {
    const entries = [
      { id: "mistral-small-latest", name: "Mistral Small", capabilities: { completion_chat: true } },
      { id: "mistral-embed", capabilities: { completion_chat: false } },
      { id: "magistral-medium-latest", capabilities: { completion_chat: true, reasoning: true } }
    ];
    const wrapped = await fake(() => ({ body: { object: "list", data: entries } }));
    const expected = {
      models: [
        { id: "magistral-medium-latest", name: "magistral-medium-latest" },
        { id: "mistral-small-latest", name: "Mistral Small" }
      ]
    };
    expect(await mistral(wrapped, { model: "" }).listModels()).toEqual(expected);
    expect(wrapped.requests[0]).toMatchObject({ method: "GET", path: "/v1/models" });
    const bare = await fake(() => ({ body: entries }));
    expect(await mistral(bare).listModels()).toEqual(expected);
  });

  it("keeps only plain model ids, cleans their names and caps the list", async () => {
    const odd = await fake(() => ({
      body: {
        data: [
          { id: "plain-model", name: "Plain\u202E Model\u0007\nv2" },
          { id: "long-name", name: "n".repeat(500) },
          { id: "evil\u202Emodel" },
          { id: "two\nlines" },
          { id: "has space" },
          { id: "\u3164" },
          { id: "모델" },
          { id: "blank-name", name: "\u3164\u2800" },
          { id: "x".repeat(201) },
          { id: 42 }
        ]
      }
    }));
    expect(await mistral(odd).listModels()).toEqual({
      models: [
        { id: "blank-name", name: "blank-name" },
        { id: "long-name", name: "long-name" },
        { id: "plain-model", name: "Plain Model v2" }
      ]
    });
    const many = await fake(() => ({ body: { data: Array.from({ length: 3000 }, (_unused, index) => ({ id: `model-${index}` })) } }));
    expect((await mistral(many).listModels()).models).toHaveLength(500);
  });
});
