import { AiError } from "../errors.js";
import { AI_SHORT_TIMEOUT_MS, aiHttpJson } from "../http.js";
import type { AiAnswer, AiFinish, AiProvider, AiTransport } from "../types.js";
import { endpoint, listFrom, modelOptions, objectFrom, requireModel, someModels, textFrom, tokenCount, type Json } from "./shared.js";

const API_VERSION = "2026-10-21";
/** Thinking counts toward this, so a short draft still needs room. */
const DEFAULT_MAX_TOKENS = 16_000;

const UNFINISHED: Record<string, AiFinish> = {
  refusal: "refused",
  max_tokens: "cut_off",
  schema_enforcement_failed: "schema_failed"
};

export interface AnthropicProviderOptions {
  base: URL;
  model: string | undefined;
  apiKey: string | undefined;
  transport: AiTransport | undefined;
  timeoutMs: number;
}

function readAnswer(json: unknown, askedFor: string): AiAnswer {
  const message = objectFrom(json);
  const stopReason = textFrom(message["stop_reason"]);
  if (stopReason === undefined) throw new AiError("malformed");
  const finish = UNFINISHED[stopReason] ?? "done";
  const text = listFrom(message["content"])
    .flatMap((block) => {
      const { type, text: blockText } = (typeof block === "object" && block !== null ? block : {}) as Json;
      return type === "text" && typeof blockText === "string" ? [blockText] : [];
    })
    .at(-1);
  if (finish === "done" && text === undefined) throw new AiError("malformed");
  const usage = (typeof message["usage"] === "object" && message["usage"] !== null ? message["usage"] : {}) as Json;
  return {
    text: text ?? "",
    finish,
    model: textFrom(message["model"]) ?? askedFor,
    inputTokens: tokenCount(usage["input_tokens"]),
    outputTokens: tokenCount(usage["output_tokens"])
  };
}

/**
 * Anthropic's Messages API. Thinking and sampling are left to the model: current models
 * refuse a request that tries to switch thinking off or set a temperature.
 */
export function createAnthropicProvider({ base, model, apiKey, transport, timeoutMs }: AnthropicProviderOptions): AiProvider {
  const headers = (): Record<string, string> => {
    if (!apiKey) throw new AiError("no_key");
    return { "x-api-key": apiKey, "anthropic-version": API_VERSION };
  };
  return {
    kind: "anthropic",
    model,
    host: base.hostname,
    timeoutMs,
    async generate(request) {
      const chosen = requireModel(model);
      const json = await aiHttpJson({
        provider: "anthropic",
        url: endpoint(base, "/v1/messages"),
        method: "POST",
        headers: headers(),
        body: {
          model: chosen,
          max_tokens: request.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
          system: request.system,
          messages: [{ role: "user", content: request.prompt }],
          ...(request.format ? { output_config: { format: { type: "json_schema", schema: request.format.schema } } } : {})
        },
        timeoutMs: request.timeoutMs ?? timeoutMs,
        signal: request.signal,
        transport
      });
      return readAnswer(json, chosen);
    },
    async listModels(options = {}) {
      const url = endpoint(base, "/v1/models");
      url.searchParams.set("limit", "1000");
      const json = await aiHttpJson({
        provider: "anthropic",
        url,
        method: "GET",
        headers: headers(),
        timeoutMs: options.timeoutMs ?? AI_SHORT_TIMEOUT_MS,
        signal: options.signal,
        transport
      });
      return { models: someModels(modelOptions(listFrom(objectFrom(json)["data"]), "id", "display_name")) };
    }
  };
}
