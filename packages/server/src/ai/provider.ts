import { aiBaseAddress } from "./address.js";
import { AiError, aiFailure, type AiResult } from "./errors.js";
import { AI_SHORT_TIMEOUT_MS } from "./http.js";
import { createAnthropicProvider } from "./providers/anthropic.js";
import { createOllamaProvider } from "./providers/ollama.js";
import { createOpenAiCompatibleProvider } from "./providers/openai-compatible.js";
import type { AiAddressSettings, AiAnswer, AiCallOptions, AiGenerateRequest, AiProvider, AiTransport } from "./types.js";

export interface AiProviderOptions {
  apiKey?: string | undefined;
  transport?: AiTransport | undefined;
  /**
   * Decided by whoever runs the server, not by the owner in Settings. Off by default, which
   * switches local models off. Hosted and OpenAI-compatible services stay public-only either way.
   */
  allowPrivateNetworks?: boolean | undefined;
}

/**
 * The client for the owner's chosen provider. The address is checked here, before any
 * request exists. There is no fallback to another provider: a failure is reported.
 */
export function createAiProvider(
  settings: AiAddressSettings & { model?: string | undefined },
  { apiKey, transport, allowPrivateNetworks = false }: AiProviderOptions = {}
): AiProvider {
  if (settings.provider === "local" && !allowPrivateNetworks) throw new AiError("local_off");
  const base = aiBaseAddress(settings);
  const model = settings.model?.trim() || undefined;
  const key = apiKey?.trim() || undefined;
  if (settings.provider === "anthropic") return createAnthropicProvider({ base, model, apiKey: key, transport });
  if (settings.provider === "openai-compatible") return createOpenAiCompatibleProvider({ base, model, apiKey: key, transport });
  return createOllamaProvider({ base, model, transport, allowPrivateNetworks });
}

/** The answer has to be complete to be used. */
export function finishedAiText(answer: AiAnswer): string {
  if (answer.finish === "refused") throw new AiError("refused");
  if (answer.finish === "cut_off") throw new AiError("cut_off");
  if (answer.finish === "schema_failed" || answer.text.trim() === "") throw new AiError("malformed");
  return answer.text;
}

export async function generateAiText(provider: AiProvider, request: AiGenerateRequest): Promise<string> {
  return finishedAiText(await provider.generate(request));
}

export interface AiConnectionTest {
  model: string;
  responseMs: number;
}

/**
 * One tiny request with a short timeout. Any answer the provider accepted counts, even a
 * cut-off one: the address, key and model have all been proven.
 */
export async function testAiConnection(
  provider: AiProvider,
  { timeoutMs = AI_SHORT_TIMEOUT_MS, signal, now = Date.now }: AiCallOptions & { now?: () => number } = {}
): Promise<AiResult<AiConnectionTest>> {
  const started = now();
  try {
    const answer = await provider.generate({
      system: "This is a connection test.",
      prompt: "Reply with the single word OK.",
      timeoutMs,
      ...(signal ? { signal } : {})
    });
    return { ok: true, value: { model: answer.model, responseMs: Math.max(0, now() - started) } };
  } catch (error) {
    return aiFailure(error);
  }
}
