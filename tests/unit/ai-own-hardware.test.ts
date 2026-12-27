import { describe, expect, it } from "vitest";
import { createAiProvider, type AiProvider } from "@loyalty-interchange/server";
import { KEY, MARKER, ask, chatAnswer, kindOf, noNetwork, shape, shapeAsJson, useFakes, type FakeAi } from "./ai-fake-provider.js";

const fake = useFakes();
const messages = [
  { role: "system", content: "You are terse." },
  { role: "user", content: "Say hello." }
];
const on = { allowPrivateNetworks: true, transport: { resolver: noNetwork.resolver } };

function local(server: FakeAi, apiKey?: string, extra: Record<string, unknown> = {}): AiProvider {
  return createAiProvider({ provider: "local", address: server.url, model: "gemma4", ...extra }, { ...(apiKey ? { apiKey } : {}), ...on });
}

function lmStudio(server: FakeAi, apiKey?: string, extra: Record<string, unknown> = {}): AiProvider {
  return createAiProvider({ provider: "lm-studio", address: server.url, model: "qwen-small", ...extra }, { ...(apiKey ? { apiKey } : {}), ...on });
}

describe("local model client (Ollama or a llama.cpp server)", () => {
  it("talks to a loopback address over plain HTTP, in the API both servers share, and never sends a key", async () => {
    const server = await fake(() => ({ body: chatAnswer({ model: "gemma4", usage: { prompt_tokens: 11, completion_tokens: 18 } }) }));
    const provider = local(server, KEY);
    expect(provider).toMatchObject({ kind: "local", host: "127.0.0.1", timeoutMs: 180_000 });
    expect(await provider.generate({ ...ask, maxOutputTokens: 300 })).toEqual({ text: "Hello there.", finish: "done", inputTokens: 11, outputTokens: 18 });
    expect(server.requests[0]).toMatchObject({ method: "POST", path: "/v1/chat/completions" });
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
    expect(server.requests[0]?.headers["x-api-key"]).toBeUndefined();
    expect(server.requests[0]?.body).not.toContain(KEY);
    expect(server.bodies()[0]).toEqual({ model: "gemma4", messages, max_tokens: 300 });
  });

  it("asks for JSON, and for no thinking when the owner switched it off", async () => {
    const server = await fake(() => ({ body: chatAnswer({ choices: [{ message: { content: "Hel" }, finish_reason: "length" }], usage: undefined }) }));
    expect(await local(server, undefined, { thinking: "off", creativity: "precise" }).generate({ ...ask, format: shape })).toMatchObject({
      finish: "cut_off",
      inputTokens: "not_reported",
      outputTokens: "not_reported"
    });
    expect(server.bodies()[0]).toEqual({
      model: "gemma4",
      messages,
      response_format: { type: "json_schema", json_schema: { name: "greeting", strict: true, schema: shapeAsJson } },
      reasoning_effort: "none",
      temperature: 0.2
    });
  });

  it("treats an answer with no message as unusable and a missing model as not found", async () => {
    const empty = await fake(() => ({ body: { model: "gemma4", done: true } }));
    expect(await kindOf(local(empty).generate(ask))).toBe("malformed");
    const missing = await fake(() => ({ status: 404, body: { error: MARKER } }));
    expect(await kindOf(local(missing).generate(ask))).toBe("not_found");
  });

  it("says so when nothing is listening", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    const address = server.url;
    await server.close();
    const provider = createAiProvider({ provider: "local", address, model: "gemma4" }, { allowPrivateNetworks: true });
    expect(await kindOf(provider.generate(ask))).toBe("unreachable");
    expect(await kindOf(provider.listModels())).toBe("unreachable");
  });

  it("connects to the address it checked, even when the name changes its answer afterwards", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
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

  it("never sends a token in the clear to a public address behind a local-looking name", async () => {
    const dialled: string[] = [];
    const provider = createAiProvider(
      { provider: "lm-studio", address: "http://kitchen-pc.local:1234", model: "qwen-small" },
      {
        apiKey: KEY,
        allowPrivateNetworks: true,
        transport: {
          resolver: async () => ["8.8.8.8"],
          send: async (request) => {
            dialled.push(request.url.href);
            return { status: 200, text: JSON.stringify(chatAnswer()) };
          }
        }
      }
    );
    expect(await kindOf(provider.generate(ask))).toBe("address_not_allowed");
    expect(await kindOf(provider.listModels())).toBe("address_not_allowed");
    expect(dialled).toEqual([]);
  });

  it("does not follow a redirect off the owner's network", async () => {
    const server = await fake(() => ({ status: 301, headers: { location: "https://elsewhere.example.test/v1/chat/completions" }, body: "" }));
    expect(await kindOf(local(server).generate(ask))).toBe("redirected");
  });

  it("lists installed models, in the shape Ollama and llama.cpp both use", async () => {
    const server = await fake(() => ({ body: { object: "list", data: [{ id: "llama-small", object: "model", owned_by: "library" }, { id: "gemma4", object: "model", owned_by: "llamacpp", meta: {} }] } }));
    expect(await local(server, undefined, { model: "" }).listModels()).toEqual({
      models: [
        { id: "gemma4", name: "gemma4" },
        { id: "llama-small", name: "llama-small" }
      ]
    });
    expect(server.requests[0]).toMatchObject({ method: "GET", path: "/v1/models" });
    const none = await fake(() => ({ body: { object: "list", data: [] } }));
    expect(await kindOf(local(none).listModels())).toBe("no_models");
  });
});

describe("LM Studio client", () => {
  it("uses LM Studio's usual address when none is typed", () => {
    const provider = createAiProvider({ provider: "lm-studio" }, { allowPrivateNetworks: true });
    expect(provider).toMatchObject({ kind: "lm-studio", host: "localhost", model: undefined, timeoutMs: 180_000 });
  });

  it("sends a chat completion, with a token only when the owner set one", async () => {
    const server = await fake(() => ({ body: chatAnswer({ model: "qwen-small" }) }));
    const answer = await lmStudio(server).generate({ ...ask, maxOutputTokens: 200 });
    expect(answer).toEqual({ text: "Hello there.", finish: "done", inputTokens: 12, outputTokens: 4 });
    expect(answer).not.toHaveProperty("model");
    await lmStudio(server, KEY).generate(ask);
    expect(server.requests[0]).toMatchObject({ method: "POST", path: "/v1/chat/completions" });
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
    expect(server.requests[1]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(server.bodies()[0]).toEqual({ model: "qwen-small", messages, max_tokens: 200 });
  });

  it("asks for JSON and a temperature, and sends nothing about thinking because LM Studio documents no switch here", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    await lmStudio(server, undefined, { thinking: "off", creativity: "expressive" }).generate({ ...ask, format: shape });
    expect(server.bodies()[0]).toEqual({
      model: "qwen-small",
      messages,
      response_format: { type: "json_schema", json_schema: { name: "greeting", strict: true, schema: shapeAsJson } },
      temperature: 0.9
    });
  });

  it("lists the models LM Studio can see and says so when it has none", async () => {
    const server = await fake(() => ({ body: { object: "list", data: [{ id: "qwen-small", object: "model" }, { id: "text-embedding-nomic", object: "model" }] } }));
    expect((await lmStudio(server).listModels()).models.map(({ id }) => id)).toEqual(["qwen-small", "text-embedding-nomic"]);
    const none = await fake(() => ({ body: { object: "list", data: [] } }));
    await expect(lmStudio(none).listModels()).rejects.toMatchObject({
      kind: "no_models",
      message: "The AI service answered but has no models to offer. Load or download a model there, then try again."
    });
  });
});

describe("the server operator's switch", () => {
  it("keeps both own-hardware providers off unless private networks are allowed", async () => {
    const server = await fake(() => ({ body: chatAnswer() }));
    for (const provider of ["local", "lm-studio"] as const) {
      for (const options of [undefined, {}, { allowPrivateNetworks: false }]) {
        expect(() => createAiProvider({ provider, address: server.url, model: "gemma4" }, options)).toThrowError(
          expect.objectContaining({
            kind: "local_off",
            message: "Models on your own computer or network are switched off on this server. Choose a hosted AI service instead, or ask whoever runs this server to switch them on."
          })
        );
      }
      expect(() => createAiProvider({ provider, address: "http://169.254.169.254", model: "gemma4" }, { allowPrivateNetworks: true })).toThrowError(
        expect.objectContaining({ kind: "address_not_allowed" })
      );
    }
    expect(server.requests).toHaveLength(0);
  });
});
