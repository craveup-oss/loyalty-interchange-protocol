import type { AiUsageLedger } from "./ai-usage-store.js";
import { AiError, type AiFailure } from "./ai/errors.js";
import { createAiService, type AiService } from "./ai/service.js";
import { AI_PROVIDER_TRAITS } from "./ai/traits.js";
import type { AiTransport } from "./ai/types.js";
import { ownerRefusal } from "./settings-errors.js";
import { SettingsError, type SettingsSectionStore, type SettingsValues } from "./settings-section.js";
import { aiSettingsFrom, aiSettingsStamp, type AiSectionValues } from "./settings-ai-values.js";

export interface AiActionOptions {
  allowPrivate: boolean;
  usage: AiUsageLedger;
  transport: AiTransport | undefined;
  now: () => Date;
}

type Store = SettingsSectionStore<AiSectionValues>;

/** The guest "Try it" writes to. Nobody real: no guest's details are read for a sample. */
export const AI_SAMPLE_GUEST = { firstName: "Sam", visitCount: 9, daysSinceLastVisit: 41, reward: { name: "Free Coffee", remaining: 1, unit: "visits" as const } };
const SAMPLE_RESTAURANT = "Example Bistro";
const LONGEST_RESTAURANT_NAME = 80;
/** Tries at reading the settings and the key as one, while other saves keep landing in between. */
const READ_ATTEMPTS = 3;

class Stale extends Error {}

interface Saved {
  values: AiSectionValues;
  stamp: string;
  key: string | undefined;
}

/**
 * The stored settings and the key that belongs to them, read from the store and never from
 * this server's memory. The values are read on both sides of the key, so a key saved for
 * another address in between is never paired with this one.
 */
async function readSaved(store: Store): Promise<Saved> {
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
    const values = await store.values();
    const reading = await store.readSecret("api_key");
    const stamp = aiSettingsStamp(values);
    if (aiSettingsStamp(await store.values()) !== stamp) continue;
    if (AI_PROVIDER_TRAITS[values.provider].key === "none") return { values, stamp, key: undefined };
    if (reading.state === "unreadable") throw new SettingsError("OpenRegulars can no longer read the saved API key. Enter it again.", "ai_key_unreadable", 409);
    return { values, stamp, key: reading.state === "saved" ? reading.value : undefined };
  }
  throw new SettingsError("Settings are being changed right now. Try again in a moment.", "settings_conflict", 409);
}

function refused(failure: AiFailure): SettingsError {
  const known = ownerRefusal(new AiError(failure.reason))!;
  return new SettingsError(failure.message, known.code, known.status);
}

function nothingFromTheBrowser(input: SettingsValues, allowed: readonly string[] = []): void {
  if (Object.keys(input).some((name) => !allowed.includes(name))) throw new SettingsError("That cannot be sent here.");
}

/**
 * The section's requests to a provider. Each runs on a click by someone who may change
 * settings, uses only what is saved, and hands back fixed sentences: never an address, and
 * never anything the provider said apart from a checked draft and model names.
 */
export function aiSectionActions({ allowPrivate, usage, transport, now }: AiActionOptions) {
  const serviceFor = (saved: Saved): AiService => createAiService({
    settings: { read: async () => aiSettingsFrom(saved.values) },
    // The key is handed over only for the provider and host it was saved for.
    keys: { read: async (scope) => (saved.values.key_scope === scope ? saved.key : undefined) },
    usage,
    allowPrivateNetworks: allowPrivate,
    ...(transport ? { transport } : {}),
    now
  });

  return {
    async models({ input, store }: { input: SettingsValues; store: Store }) {
      nothingFromTheBrowser(input);
      const listed = await serviceFor(await readSaved(store)).listModels();
      if (!listed.ok) throw refused(listed);
      return { models: listed.value.models.map(({ id, name }) => ({ id, name })) };
    },

    async test({ input, store }: { input: SettingsValues; store: Store }) {
      nothingFromTheBrowser(input);
      const saved = await readSaved(store);
      const outcome = await serviceFor(saved).testConnection();
      const result = outcome.ok ? { ok: true } : { ok: false, message: outcome.message };
      const { toSave } = outcome;
      if (toSave === undefined) return { ...result, kept: false };
      try {
        // Kept only if nothing that was tested, the key included, changed while it ran.
        await store.change(({ values }) => {
          if (aiSettingsStamp(values) !== saved.stamp) throw new Stale();
          return { values: { ...values, last_test: toSave } };
        });
      } catch (error) {
        if (!(error instanceof Stale)) throw error;
        return { ...result, kept: false };
      }
      return { ...result, kept: true };
    },

    async try({ input, store }: { input: SettingsValues; store: Store }) {
      nothingFromTheBrowser(input, ["restaurant_name"]);
      const typed = input["restaurant_name"] ?? "";
      if (typeof typed !== "string" || typed.trim().length > LONGEST_RESTAURANT_NAME) throw new SettingsError("That is not a restaurant name.");
      const saved = await readSaved(store);
      const { firstName, visitCount, daysSinceLastVisit, reward } = AI_SAMPLE_GUEST;
      const draft = await serviceFor(saved).sampleGuestMessage({
        restaurantName: typed.trim() || SAMPLE_RESTAURANT,
        tone: "warm",
        reason: { kind: "gone_quiet" },
        facts: AI_SAMPLE_GUEST,
        otherRewardNames: []
      });
      if (!draft.ok) throw refused(draft);
      if (aiSettingsStamp(await store.values()) !== saved.stamp) {
        throw new SettingsError("Your settings changed while this was being written, so it was thrown away. Try it again.", "ai_settings_changed", 409);
      }
      const { subject, body, facts, mentions, notice } = draft.value;
      return {
        subject,
        body,
        facts,
        mentions,
        notice,
        stamp: saved.stamp,
        guest: { first_name: firstName, visits: visitCount, days_since_last_visit: daysSinceLastVisit, reward: reward.name, reward_remaining: reward.remaining, reward_unit: reward.unit }
      };
    }
  };
}
