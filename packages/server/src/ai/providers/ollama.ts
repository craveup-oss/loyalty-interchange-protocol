import { AiError } from "../errors.js";
import { AI_SHORT_TIMEOUT_MS, aiHttpJson } from "../http.js";
import type { AiAnswer, AiProvider, AiTransport } from "../types.js";
import { endpoint, listFrom, modelOptions, objectFrom, requireModel, textFrom, tokenCount } from "./shared.js";

export interface OllamaProviderOptions {
  base: URL;
  model: string | undefined;
  transport: AiTransport | undefined;
  /** The server operator's switch. Without it this provider cannot be created. */
  allowPrivateNetworks: boolean;
}

function readAnswer(json: unknown, askedFor: string): AiAnswer {
  const reply = objectFrom(json);
  const content = textFrom(objectFrom(reply["message"])["content"]);
  if (content === undefined) throw new AiError("malformed");
  return {
    text: content,
    finish: reply["done_reason"] === "length" ? "cut_off" : "done",
    model: textFrom(reply["model"]) ?? askedFor,
    inputTokens: tokenCount(reply["prompt_eval_count"]),
    outputTokens: tokenCount(reply["eval_count"])
  };
}

/** Ollama on the owner's own hardware. It takes no key, so none is ever attached. */
export function createOllamaProvider({ base, model, transport, allowPrivateNetworks }: OllamaProviderOptions): AiProvider {
  if (!allowPrivateNetworks) throw new AiError("local_off");
  return {
    kind: "local",
    model,
    host: base.hostname,
    async generate(request) {
      const chosen = requireModel(model);
      const json = await aiHttpJson({
        provider: "local",
        url: endpoint(base, "/api/chat"),
        method: "POST",
        body: {
          model: chosen,
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.prompt }
          ],
          stream: false,
          ...(request.format ? { format: request.format.schema } : {}),
          ...(request.maxOutputTokens === undefined ? {} : { options: { num_predict: request.maxOutputTokens } })
        },
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        transport,
        allowPrivateNetworks
      });
      return readAnswer(json, chosen);
    },
    async listModels(options = {}) {
      const json = await aiHttpJson({
        provider: "local",
        url: endpoint(base, "/api/tags"),
        method: "GET",
        timeoutMs: options.timeoutMs ?? AI_SHORT_TIMEOUT_MS,
        signal: options.signal,
        transport,
        allowPrivateNetworks
      });
      return { source: "live", models: modelOptions(listFrom(objectFrom(json)["models"]), "name") };
    }
  };
}
