import { AiError } from "../errors.js";
import { AI_SHORT_TIMEOUT_MS, aiHttpJson } from "../http.js";
import type { AiAnswer, AiFinish, AiProvider, AiTransport } from "../types.js";
import { endpoint, listFrom, modelOptions, objectFrom, requireModel, textFrom, tokenCount, type Json } from "./shared.js";

export interface OpenAiCompatibleProviderOptions {
  base: URL;
  model: string | undefined;
  apiKey: string | undefined;
  transport: AiTransport | undefined;
}

/** An address with no path gets the usual /v1; anything else is used as the owner typed it. */
function apiRoot(base: URL): URL {
  return base.pathname.replace(/\/+$/, "") === "" ? endpoint(base, "/v1") : base;
}

function readAnswer(json: unknown, askedFor: string): AiAnswer {
  const completion = objectFrom(json);
  const choice = objectFrom(listFrom(completion["choices"])[0]);
  const message = objectFrom(choice["message"]);
  const { content, refusal } = message;
  if (content !== undefined && content !== null && typeof content !== "string") throw new AiError("malformed");
  const finishReason = textFrom(choice["finish_reason"]);
  const finish: AiFinish =
    (typeof refusal === "string" && refusal !== "") || finishReason === "content_filter"
      ? "refused"
      : finishReason === "length"
        ? "cut_off"
        : "done";
  if (finish === "done" && typeof content !== "string") throw new AiError("malformed");
  const usage = (typeof completion["usage"] === "object" && completion["usage"] !== null ? completion["usage"] : {}) as Json;
  return {
    text: content ?? "",
    finish,
    model: textFrom(completion["model"]) ?? askedFor,
    inputTokens: tokenCount(usage["prompt_tokens"]),
    outputTokens: tokenCount(usage["completion_tokens"])
  };
}

export function createOpenAiCompatibleProvider({ base, model, apiKey, transport }: OpenAiCompatibleProviderOptions): AiProvider {
  const root = apiRoot(base);
  const headers: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  return {
    kind: "openai-compatible",
    model,
    host: base.hostname,
    async generate(request) {
      const chosen = requireModel(model);
      const json = await aiHttpJson({
        provider: "openai-compatible",
        url: endpoint(root, "/chat/completions"),
        method: "POST",
        headers,
        body: {
          model: chosen,
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.prompt }
          ],
          ...(request.maxOutputTokens === undefined ? {} : { max_completion_tokens: request.maxOutputTokens }),
          ...(request.format
            ? { response_format: { type: "json_schema", json_schema: { name: request.format.name, strict: true, schema: request.format.schema } } }
            : {})
        },
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        transport
      });
      return readAnswer(json, chosen);
    },
    async listModels(options = {}) {
      const json = await aiHttpJson({
        provider: "openai-compatible",
        url: endpoint(root, "/models"),
        method: "GET",
        headers,
        timeoutMs: options.timeoutMs ?? AI_SHORT_TIMEOUT_MS,
        signal: options.signal,
        transport
      });
      const models = modelOptions(listFrom(objectFrom(json)["data"]), "id");
      return { source: "live", models: [...models].sort((a, b) => a.id.localeCompare(b.id)) };
    }
  };
}
