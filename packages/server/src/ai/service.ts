import { aiKeyScope } from "./address.js";
import { draftDailyNote, type DailyNoteNumbers } from "./daily-note.js";
import { AI_ERROR_MESSAGES, AiError, aiFailure, type AiErrorKind, type AiResult } from "./errors.js";
import { draftGuestMessage, type GuestDraftInput, type GuestMessageDraft } from "./guest-draft.js";
import { createAiProvider, testAiConnection, type AiConnectionTest } from "./provider.js";
import { aiTestToSave } from "./settings.js";
import { AI_PROVIDER_TRAITS } from "./traits.js";
import type { AiCallOptions, AiConnectionSettings, AiKeySource, AiModelList, AiProvider, AiSavedTest, AiSettingsSource, AiTransport } from "./types.js";
import { recordAiUsage, type AiTask, type AiUsageSink } from "./usage.js";

export interface AiServiceDeps {
  settings: AiSettingsSource;
  keys: AiKeySource;
  usage: AiUsageSink;
  /**
   * The server operator's switch: a self-hosted install passes true, a hosted one leaves it
   * off. It lets the local model, LM Studio and an OpenAI-compatible service use the owner's
   * own network. It is never an owner setting.
   */
  allowPrivateNetworks?: boolean;
  transport?: AiTransport;
  now?: () => Date;
  /** Called, with no detail, when the outcome of a request could not be written down. For the server's own log. */
  onUsageError?: () => void;
}

/** What the owner has typed in Settings but not saved yet, for "Test connection" and the model list. */
export interface AiConnectionCandidate {
  settings?: AiConnectionSettings;
  /** A key typed just now. When absent, the saved key for the same provider and host is used. */
  apiKey?: string;
}

export type GuestDraftRequest = Pick<GuestDraftInput, "restaurantName" | "tone" | "reason" | "facts"> & {
  /** The restaurant's other rewards, so a draft naming one this guest does not have is refused. Never sent to the model. */
  otherRewardNames: readonly string[];
};

export interface DailyNoteRequest {
  numbers: DailyNoteNumbers;
  /** The sentence Home shows without AI. It is returned unchanged whenever AI is off or fails. */
  builtIn: string;
}

export interface DailyNote {
  text: string;
  source: "ai" | "built_in";
  /** Why the built-in sentence was used. Not for showing: Home simply shows the sentence. */
  reason?: AiErrorKind;
}

export type AiTestOutcome = AiResult<AiConnectionTest> & { toSave?: AiSavedTest };

const ADDRESS_REFUSED: ReadonlySet<AiErrorKind> = new Set(["address_not_allowed", "local_off", "no_address"]);

export const AI_MODEL_LIST_FAILED = "Could not list the models.";

export interface AiService {
  /**
   * A failed result means: use the standard message instead. How the restaurant sounds, the
   * promise switch and creativity come from Settings, not from the caller.
   */
  draftGuestMessage(input: GuestDraftRequest, options?: AiCallOptions): Promise<AiResult<GuestMessageDraft>>;
  /**
   * "Try it" in Settings: the same draft, for a made-up guest, whether or not AI is switched
   * on. It counts as a test in usage, never as a guest message.
   */
  sampleGuestMessage(input: GuestDraftRequest, options?: AiCallOptions): Promise<AiResult<GuestMessageDraft>>;
  /**
   * The short note on Home. It never fails: it returns the built-in sentence unless the
   * owner switched the AI note on and a checked note came back. Only totals are sent.
   */
  dailyNote(request: DailyNoteRequest, options?: AiCallOptions): Promise<DailyNote>;
  /**
   * `toSave` is the record to keep as the last test result when the saved settings were
   * tested. It is absent when there was nothing to test, and when the address was refused.
   */
  testConnection(candidate?: AiConnectionCandidate, options?: AiCallOptions): Promise<AiTestOutcome>;
  /** The live list to choose from. A failure's message starts with AI_MODEL_LIST_FAILED and then says why. */
  listModels(candidate?: AiConnectionCandidate, options?: AiCallOptions): Promise<AiResult<AiModelList>>;
}

/**
 * Ties the library to the settings, key and usage stores. It keeps no state of its own
 * and never logs; every method returns a result instead of throwing.
 */
export function createAiService({ settings: source, keys, usage, allowPrivateNetworks = false, transport, now = () => new Date(), onUsageError }: AiServiceDeps): AiService {
  const counted = (provider: AiProvider, task: AiTask, monthlyLimit: number | undefined): AiProvider =>
    recordAiUsage(provider, { task, sink: usage, now, monthlyLimit, onSettleFailed: onUsageError });
  const providerFor = async (settings: AiConnectionSettings, typedKey?: string): Promise<AiProvider> => {
    // Checked before the key store is asked, so a refused address never reads a key.
    const unkeyed = createAiProvider(settings, { transport, allowPrivateNetworks });
    if (AI_PROVIDER_TRAITS[settings.provider].key === "none") return unkeyed;
    const apiKey = typedKey ?? (await keys.read(aiKeyScope(settings)));
    return createAiProvider(settings, { apiKey, transport, allowPrivateNetworks });
  };
  const candidateSettings = async (candidate: AiConnectionCandidate): Promise<AiConnectionSettings> => {
    const settings = candidate.settings ?? (await source.read());
    if (settings === undefined) throw new AiError("off");
    return settings;
  };

  const guestMessage = async (input: GuestDraftRequest, options: AiCallOptions, task: "guest_draft" | "connection_test"): Promise<AiResult<GuestMessageDraft>> => {
    try {
      const settings = await source.read();
      // A sample is asked for on a click in Settings, like a connection test, so it does not wait for the switch.
      if (settings === undefined || (task === "guest_draft" && settings.enabled !== true)) throw new AiError("off");
      const provider = counted(await providerFor(settings), task, settings.monthlyRequestLimit);
      const { restaurantName, tone, reason, facts, otherRewardNames } = input;
      const { guidanceOverride, onlyPromiseFromFacts, creativity } = settings;
      return { ok: true, value: await draftGuestMessage(provider, { restaurantName, tone, reason, facts, otherRewardNames, guidanceOverride, onlyPromiseFromFacts, creativity }, options) };
    } catch (error) {
      return aiFailure(error);
    }
  };

  return {
    draftGuestMessage: (input, options = {}) => guestMessage(input, options, "guest_draft"),
    sampleGuestMessage: (input, options = {}) => guestMessage(input, options, "connection_test"),
    async dailyNote({ numbers, builtIn }, options = {}) {
      try {
        const settings = await source.read();
        if (settings?.enabled !== true || settings.dailyNoteWithAi !== true) throw new AiError("off");
        const provider = counted(await providerFor(settings), "daily_note", settings.monthlyRequestLimit);
        return { text: await draftDailyNote(provider, numbers, { ...options, creativity: settings.creativity }), source: "ai" };
      } catch (error) {
        return { text: builtIn, source: "built_in", reason: aiFailure(error).reason };
      }
    },
    async testConnection(candidate = {}, options = {}) {
      let settings: AiConnectionSettings;
      try {
        settings = await candidateSettings(candidate);
      } catch (error) {
        return aiFailure(error);
      }
      const started = now();
      let result: AiResult<AiConnectionTest>;
      try {
        const provider = counted(await providerFor(settings, candidate.apiKey), "connection_test", (await source.read())?.monthlyRequestLimit);
        result = await testAiConnection(provider, { ...options, now: () => now().getTime() });
      } catch (error) {
        result = aiFailure(error);
      }
      // A refused address is never stored, in any form: it may be a typing mistake holding a password or a key.
      return !result.ok && ADDRESS_REFUSED.has(result.reason) ? result : { ...result, toSave: aiTestToSave(settings, result, started) };
    },
    async listModels(candidate = {}, options = {}) {
      try {
        return { ok: true, value: await (await providerFor(await candidateSettings(candidate), candidate.apiKey)).listModels(options) };
      } catch (error) {
        const failure = aiFailure(error);
        return { ...failure, message: `${AI_MODEL_LIST_FAILED} ${AI_ERROR_MESSAGES[failure.reason]}` };
      }
    }
  };
}
