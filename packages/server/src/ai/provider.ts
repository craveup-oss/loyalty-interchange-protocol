import { Type } from "@sinclair/typebox";
import { aiBaseAddress } from "./address.js";
import { AiError, aiFailure, type AiResult } from "./errors.js";
import { createAnthropicProvider } from "./providers/anthropic.js";
import { createOpenAiCompatibleProvider } from "./providers/openai-compatible.js";
import { aiTemperature, aiTimeoutMs } from "./settings.js";
import { AI_PROVIDER_TRAITS } from "./traits.js";
import type { AiAnswer, AiCallOptions, AiConnectionSettings, AiGenerateRequest, AiProvider, AiTransport } from "./types.js";

export interface AiProviderOptions {
  apiKey?: string | undefined;
  transport?: AiTransport | undefined;
  /**
   * Decided by whoever runs the server, not by the owner in Settings. Off by default, which
   * switches the local model and LM Studio off and keeps an OpenAI-compatible service on
   * the public internet. Anthropic and Mistral stay public-only either way.
   */
  allowPrivateNetworks?: boolean | undefined;
}

/**
 * The client for the owner's chosen provider. The address is checked here, before any
 * request exists. No model is chosen for the owner, and there is no fallback to another
 * provider: a failure is reported.
 */
export function createAiProvider(settings: AiConnectionSettings, { apiKey, transport, allowPrivateNetworks = false }: AiProviderOptions = {}): AiProvider {
  const { provider } = settings;
  const common = {
    base: aiBaseAddress(settings, { allowPrivateNetworks }),
    model: settings.model?.trim() || undefined,
    apiKey: AI_PROVIDER_TRAITS[provider].key === "none" ? undefined : apiKey?.trim() || undefined,
    transport,
    timeoutMs: aiTimeoutMs(settings)
  };
  if (provider === "anthropic") return createAnthropicProvider(common);
  return createOpenAiCompatibleProvider({
    ...common,
    kind: provider,
    thinking: settings.thinking ?? "automatic",
    temperature: aiTemperature(provider, settings.creativity),
    allowPrivateNetworks
  });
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
  /** The model that was asked for. */
  model: string;
  responseMs: number;
}

const TestSchema = Type.Object({ reply: Type.String() }, { additionalProperties: false });

/**
 * One tiny request, sent exactly as a real draft would be: same model, thinking, creativity,
 * timeout and required JSON shape, so anything the provider refuses shows up here. Any answer the provider
 * accepted counts, even a cut-off one: the address, key and model have all been proven.
 */
export async function testAiConnection(
  provider: AiProvider,
  { timeoutMs, signal, now = Date.now }: AiCallOptions & { now?: () => number } = {}
): Promise<AiResult<AiConnectionTest>> {
  const started = now();
  try {
    await provider.generate({
      system: "This is a connection test.",
      prompt: 'Answer with JSON only, in the form {"reply": "OK"}.',
      format: { name: "connection_test", schema: TestSchema },
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(signal ? { signal } : {})
    });
    return { ok: true, value: { model: provider.model ?? "", responseMs: Math.max(0, now() - started) } };
  } catch (error) {
    return aiFailure(error);
  }
}
