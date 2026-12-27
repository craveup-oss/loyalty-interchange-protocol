import { AiError } from "../errors.js";
import { AI_SHORT_TIMEOUT_MS, aiHttpJson } from "../http.js";
import { AI_PROVIDER_TRAITS } from "../traits.js";
import type { AiAnswer, AiFinish, AiProvider, AiProviderKind, AiThinking, AiTransport } from "../types.js";
import { endpoint, listFrom, modelOptions, objectFrom, requireModel, someModels, textFrom, tokenCount, type Json } from "./shared.js";

export type OpenAiStyleKind = Exclude<AiProviderKind, "anthropic">;

/**
 * The four providers that speak the chat completions API differ in these two ways only.
 * LM Studio documents no way to switch thinking off on this API, so nothing is sent for it.
 */
const DIALECTS: Record<OpenAiStyleKind, { limit: "max_tokens" | "max_completion_tokens"; thinkingOff: Json }> = {
  "openai-compatible": { limit: "max_completion_tokens", thinkingOff: { reasoning_effort: "none" } },
  local: { limit: "max_tokens", thinkingOff: { reasoning_effort: "none" } },
  "lm-studio": { limit: "max_tokens", thinkingOff: {} },
  mistral: { limit: "max_tokens", thinkingOff: { reasoning_effort: "none" } }
};

const UNFINISHED: Record<string, AiFinish> = { length: "cut_off", model_length: "cut_off", content_filter: "refused" };

export interface OpenAiCompatibleProviderOptions {
  kind: OpenAiStyleKind;
  base: URL;
  model: string | undefined;
  apiKey: string | undefined;
  transport: AiTransport | undefined;
  timeoutMs: number;
  thinking: AiThinking;
  temperature: number | undefined;
  allowPrivateNetworks: boolean;
}

/** An address with no path gets the usual /v1; anything else is used as the owner typed it. */
function apiRoot(base: URL): URL {
  return base.pathname.replace(/\/+$/, "") === "" ? endpoint(base, "/v1") : base;
}

/** The answer's text: a string, or (Mistral) pieces of which only the text ones count. */
function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const pieces = content.flatMap((piece) => {
    const { type, text } = (typeof piece === "object" && piece !== null ? piece : {}) as Json;
    return type === "text" && typeof text === "string" ? [text] : [];
  });
  return pieces.length === 0 ? undefined : pieces.join("");
}

/** Some local models write their thinking into the answer itself. Found by position, not by pattern: the answer can be huge. */
function withoutThinking(text: string): string {
  const answer = text.trimStart();
  if (answer.slice(0, 7).toLowerCase() !== "<think>") return text;
  const end = answer.toLowerCase().indexOf("</think>");
  return end === -1 ? text : answer.slice(end + 8).trimStart();
}

function readAnswer(json: unknown): AiAnswer {
  const completion = objectFrom(json);
  const choice = objectFrom(listFrom(completion["choices"])[0]);
  const message = objectFrom(choice["message"]);
  const { content, refusal } = message;
  const text = textOf(content);
  if (text === undefined && content !== undefined && content !== null) throw new AiError("malformed");
  const finishReason = textFrom(choice["finish_reason"]);
  if (finishReason === "error") throw new AiError("service_error");
  const finish: AiFinish = typeof refusal === "string" && refusal !== "" ? "refused" : (UNFINISHED[finishReason ?? ""] ?? "done");
  if (finish === "done" && text === undefined) throw new AiError("malformed");
  const usage = (typeof completion["usage"] === "object" && completion["usage"] !== null ? completion["usage"] : {}) as Json;
  return {
    text: withoutThinking(text ?? ""),
    finish,
    inputTokens: tokenCount(usage["prompt_tokens"]),
    outputTokens: tokenCount(usage["completion_tokens"])
  };
}

/** Models that say they cannot chat (embeddings and the like) are left out. */
function canChat(entry: unknown): boolean {
  const capabilities = (typeof entry === "object" && entry !== null ? (entry as Json)["capabilities"] : undefined) as Json | undefined;
  return !(typeof capabilities === "object" && capabilities !== null && capabilities["completion_chat"] === false);
}

/**
 * One client for every provider that speaks the chat completions API: an OpenAI-compatible
 * service, Mistral, LM Studio, and the local model (Ollama and llama.cpp both serve it).
 */
export function createOpenAiCompatibleProvider(options: OpenAiCompatibleProviderOptions): AiProvider {
  const { kind, base, model, apiKey, transport, timeoutMs, thinking, temperature, allowPrivateNetworks } = options;
  const dialect = DIALECTS[kind];
  const needsKey = AI_PROVIDER_TRAITS[kind].key;
  const root = apiRoot(base);
  const headers = (): Record<string, string> => {
    if (needsKey === "required" && !apiKey) throw new AiError("no_key");
    return apiKey && needsKey !== "none" ? { authorization: `Bearer ${apiKey}` } : {};
  };
  return {
    kind,
    model,
    host: base.hostname,
    timeoutMs,
    async generate(request) {
      const chosen = requireModel(model);
      const json = await aiHttpJson({
        provider: kind,
        url: endpoint(root, "/chat/completions"),
        method: "POST",
        headers: headers(),
        body: {
          model: chosen,
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.prompt }
          ],
          ...(request.maxOutputTokens === undefined ? {} : { [dialect.limit]: request.maxOutputTokens }),
          ...(request.format
            ? { response_format: { type: "json_schema", json_schema: { name: request.format.name, strict: true, schema: request.format.schema } } }
            : {}),
          ...(thinking === "off" ? dialect.thinkingOff : {}),
          ...(temperature === undefined ? {} : { temperature })
        },
        timeoutMs: request.timeoutMs ?? timeoutMs,
        signal: request.signal,
        transport,
        allowPrivateNetworks
      });
      return readAnswer(json);
    },
    async listModels(listOptions = {}) {
      const json = await aiHttpJson({
        provider: kind,
        url: endpoint(root, "/models"),
        method: "GET",
        headers: headers(),
        timeoutMs: listOptions.timeoutMs ?? AI_SHORT_TIMEOUT_MS,
        signal: listOptions.signal,
        transport,
        allowPrivateNetworks
      });
      // Mistral documents both a wrapped list and a bare one.
      const entries = listFrom(Array.isArray(json) ? json : objectFrom(json)["data"]).filter(canChat);
      return { models: someModels([...modelOptions(entries, "id", "name")].sort((a, b) => a.id.localeCompare(b.id))) };
    }
  };
}
