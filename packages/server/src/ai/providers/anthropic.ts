import { AiError } from "../errors.js";
import { AI_SHORT_TIMEOUT_MS, aiHttpJson } from "../http.js";
import type { AiAnswer, AiFinish, AiModelOption, AiProvider, AiTransport } from "../types.js";
import { endpoint, listFrom, modelOptions, objectFrom, requireModel, textFrom, tokenCount, type Json } from "./shared.js";

const API_VERSION = "2026-10-21";
/** Thinking counts toward this, so a short draft still needs room. */
const DEFAULT_MAX_TOKENS = 16_000;

export const AI_ANTHROPIC_DEFAULT_MODEL = "claude-opus-5-6";

/** Offered before a key is saved, when the live list cannot be asked for yet. */
export const AI_ANTHROPIC_BUILT_IN_MODELS: readonly AiModelOption[] = [
  { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
  { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" }
];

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

export function createAnthropicProvider({ base, model, apiKey, transport }: AnthropicProviderOptions): AiProvider {
  const headers = (): Record<string, string> => {
    if (!apiKey) throw new AiError("no_key");
    return { "x-api-key": apiKey, "anthropic-version": API_VERSION };
  };
  return {
    kind: "anthropic",
    model,
    host: base.hostname,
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
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        transport
      });
      return readAnswer(json, chosen);
    },
    async listModels(options = {}) {
      if (!apiKey) return { source: "built_in", models: [...AI_ANTHROPIC_BUILT_IN_MODELS] };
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
      return { source: "live", models: modelOptions(listFrom(objectFrom(json)["data"]), "id", "display_name") };
    }
  };
}
