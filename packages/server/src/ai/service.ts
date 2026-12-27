import { aiKeyScope } from "./address.js";
import { AiError, aiFailure, type AiResult } from "./errors.js";
import { draftGuestMessage, type GuestDraftInput, type GuestMessageDraft } from "./guest-draft.js";
import { createAiProvider, testAiConnection, type AiConnectionTest } from "./provider.js";
import type { AiAddressSettings, AiCallOptions, AiKeySource, AiModelList, AiProvider, AiSettingsSource, AiTransport } from "./types.js";
import { assertAiMonthlyLimit, recordAiUsage, type AiUsageSink } from "./usage.js";

export interface AiServiceDeps {
  settings: AiSettingsSource;
  keys: AiKeySource;
  usage: AiUsageSink;
  /** The server operator's switch for local models. Off unless set. */
  allowPrivateNetworks?: boolean;
  transport?: AiTransport;
  now?: () => Date;
}

/** What the owner has typed in Settings but not saved yet, for "Test connection" and the model list. */
export interface AiConnectionCandidate {
  settings?: AiAddressSettings & { model?: string | undefined };
  /** A key typed just now. When absent, the saved key for the same provider and host is used. */
  apiKey?: string;
}

export interface AiService {
  /** A failed result means: use the standard message instead. */
  draftGuestMessage(input: Omit<GuestDraftInput, "guidanceOverride">, options?: AiCallOptions): Promise<AiResult<GuestMessageDraft>>;
  testConnection(candidate?: AiConnectionCandidate, options?: AiCallOptions): Promise<AiResult<AiConnectionTest>>;
  listModels(candidate?: AiConnectionCandidate, options?: AiCallOptions): Promise<AiResult<AiModelList>>;
}

/**
 * Ties the library to the settings, key and usage stores. It keeps no state of its own
 * and never logs; every method returns a result instead of throwing.
 */
export function createAiService({ settings: source, keys, usage, allowPrivateNetworks = false, transport, now = () => new Date() }: AiServiceDeps): AiService {
  const providerFor = async (settings: AiAddressSettings & { model?: string | undefined }, typedKey?: string): Promise<AiProvider> => {
    if (settings.provider === "local" && !allowPrivateNetworks) throw new AiError("local_off");
    const apiKey = settings.provider === "local" ? undefined : (typedKey ?? (await keys.read(aiKeyScope(settings))));
    return createAiProvider(settings, { apiKey, transport, allowPrivateNetworks });
  };
  const candidateProvider = async (candidate: AiConnectionCandidate): Promise<AiProvider> => {
    const settings = candidate.settings ?? (await source.read());
    if (settings === undefined) throw new AiError("off");
    return providerFor(settings, candidate.apiKey);
  };

  return {
    async draftGuestMessage(input, options = {}) {
      try {
        const settings = await source.read();
        if (settings?.enabled !== true) throw new AiError("off");
        await assertAiMonthlyLimit(usage, settings.monthlyRequestLimit, now());
        const provider = recordAiUsage(await providerFor(settings), { task: "guest_draft", sink: usage, now });
        return { ok: true, value: await draftGuestMessage(provider, { ...input, guidanceOverride: settings.guidanceOverride }, options) };
      } catch (error) {
        return aiFailure(error);
      }
    },
    async testConnection(candidate = {}, options = {}) {
      try {
        const provider = recordAiUsage(await candidateProvider(candidate), { task: "connection_test", sink: usage, now });
        return await testAiConnection(provider, { ...options, now: () => now().getTime() });
      } catch (error) {
        return aiFailure(error);
      }
    },
    async listModels(candidate = {}, options = {}) {
      try {
        return { ok: true, value: await (await candidateProvider(candidate)).listModels(options) };
      } catch (error) {
        return aiFailure(error);
      }
    }
  };
}
