import { createHash, randomUUID } from "node:crypto";
import { aiBaseAddress, aiKeyScope } from "./ai/address.js";
import { AiError } from "./ai/errors.js";
import { aiGuidanceOverrideToStore } from "./ai/guidance.js";
import { aiConnectionFingerprint, aiTimeoutSecondsToStore } from "./ai/settings.js";
import { AI_PROVIDER_TRAITS } from "./ai/traits.js";
import {
  AI_CREATIVITY_STEPS,
  AI_PROVIDER_KINDS,
  AI_THINKING_MODES,
  type AiCreativity,
  type AiProviderKind,
  type AiSavedTest,
  type AiSettings,
  type AiThinking
} from "./ai/types.js";
import { SettingsError, type SettingsSectionEdit, type SettingsValues } from "./settings-section.js";

/** The AI section as stored. The API key is a secret beside it, never a value. */
export interface AiSectionValues {
  enabled: boolean;
  provider: AiProviderKind;
  address?: string;
  model?: string;
  thinking?: AiThinking;
  timeout_seconds?: number;
  creativity?: AiCreativity;
  only_promise_from_facts: boolean;
  monthly_request_limit?: number;
  /** The owner's own "how we sound" note. Absent means the built-in one. */
  guidance?: string;
  /** Kept by the server: the last "Test connection", for exactly what is saved now. */
  last_test?: AiSavedTest;
  /** Kept by the server: a SHA-256 of the provider and whole address the saved key was entered for. */
  key_scope?: string;
  /** Kept by the server: made up afresh for every key saved, so nothing kept for one key fits another. */
  key_id?: string;
  /**
   * Never stored. It travels with a key from the owner's screen to the end of that one save:
   * the provider and address the owner was looking at when they typed the key.
   */
  key_for?: { provider: string; address: string };
}

const OWNER_FIELDS = new Set(["key_for", "enabled", "provider", "address", "model", "thinking", "timeout_seconds", "creativity", "only_promise_from_facts", "monthly_request_limit", "guidance"]);
const LONGEST_ADDRESS = 2048;
const LONGEST_MODEL = 200;
const LARGEST_LIMIT = 1_000_000;
const LIMIT_SENTENCE = "Set the monthly limit to a whole number from 1 to 1,000,000, or leave it empty for no limit.";

export const PROVIDER_NAMES: Record<AiProviderKind, string> = {
  local: "Local model",
  "lm-studio": "LM Studio",
  "openai-compatible": "OpenAI-compatible",
  anthropic: "Anthropic",
  mistral: "Mistral"
};

export function aiSectionDefaults(allowPrivate: boolean): AiSectionValues {
  return { enabled: false, provider: allowPrivate ? "local" : "anthropic", only_promise_from_facts: true };
}

/** The stored values as the AI library reads them. */
export function aiSettingsFrom(values: AiSectionValues): AiSettings {
  return {
    enabled: values.enabled,
    provider: values.provider,
    address: values.address,
    model: values.model,
    thinking: values.thinking,
    timeoutSeconds: values.timeout_seconds,
    creativity: values.creativity,
    onlyPromiseFromFacts: values.only_promise_from_facts,
    monthlyRequestLimit: values.monthly_request_limit,
    guidanceOverride: values.guidance,
    lastTest: values.last_test
  };
}

const emptied = (value: unknown): boolean => value === null || (typeof value === "string" && value.trim() === "");
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], sentence: string): T => {
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new SettingsError(sentence);
  return value as T;
};
const flag = (value: unknown): boolean => {
  if (typeof value !== "boolean") throw new SettingsError("Choose on or off.");
  return value;
};
const without = <T extends object, K extends keyof T>(record: T, ...names: K[]): Omit<T, K> =>
  Object.fromEntries(Object.entries(record).filter(([name]) => !names.includes(name as K))) as Omit<T, K>;

function modelName(value: unknown): string {
  // A model name goes into a request and onto the screen, so it is one short line of ordinary text.
  if (typeof value !== "string" || value.trim().length > LONGEST_MODEL || /[\p{Cc}\p{Cf}]/u.test(value.trim())) throw new SettingsError("That is not a model name.");
  return value.trim();
}

function monthlyLimit(value: unknown): number {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  const limit = /^\d{1,7}$/.test(text) ? Number(text) : Number.NaN;
  if (!(limit >= 1 && limit <= LARGEST_LIMIT)) throw new SettingsError(LIMIT_SENTENCE);
  return limit;
}

/** The address as typed, once this server has agreed to use it. A refused one is never stored or repeated. */
function address(provider: AiProviderKind, value: unknown, allowPrivate: boolean): string {
  if (typeof value !== "string" || value.trim().length > LONGEST_ADDRESS) throw new AiError("address_not_allowed");
  const typed = value.trim();
  aiBaseAddress({ provider, address: typed }, { allowPrivateNetworks: allowPrivate });
  return typed;
}

/** What the owner's screen showed when a key was typed. Only its shape is checked here: it is compared, never used. */
function keyFor(value: unknown): { provider: string; address: string } {
  const { provider, address = "" } = (typeof value === "object" && value !== null ? value : {}) as { provider?: unknown; address?: unknown };
  if (typeof provider !== "string" || typeof address !== "string" || address.length > LONGEST_ADDRESS) throw new SettingsError("That cannot be changed here.");
  return { provider, address };
}

/** One optional field: left alone when not sent, removed when emptied, otherwise read. */
function optional<K extends keyof AiSectionValues>(input: SettingsValues, name: K, read: (value: unknown) => NonNullable<AiSectionValues[K]>): Partial<AiSectionValues> | "removed" | undefined {
  if (!Object.hasOwn(input, name)) return undefined;
  return emptied(input[name]) ? "removed" : ({ [name]: read(input[name]) } as Partial<AiSectionValues>);
}

/** What an owner's save may change. Everything the server keeps for itself is refused. */
export function validateAiValues(input: SettingsValues, current: AiSectionValues, allowPrivate: boolean): AiSectionValues {
  if (Object.keys(input).some((name) => !OWNER_FIELDS.has(name))) throw new SettingsError("That cannot be changed here.");
  const provider = Object.hasOwn(input, "provider") ? oneOf(input["provider"], AI_PROVIDER_KINDS, "Choose one of the five AI services.") : current.provider;
  // Another card starts from its own address and no model: neither belongs to the new service.
  const base = provider === current.provider ? current : without(current, "address", "model");
  const traits = AI_PROVIDER_TRAITS[provider];
  if (provider !== current.provider && traits.ownHardware && !allowPrivate) throw new AiError("local_off");
  const fields = [
    traits.fixedAddress === undefined ? optional(input, "address", (value) => address(provider, value, allowPrivate)) : "removed",
    optional(input, "model", modelName),
    optional(input, "thinking", (value) => oneOf(value, AI_THINKING_MODES, "Choose Automatic or Off.")),
    optional(input, "timeout_seconds", (value) => {
      const seconds = aiTimeoutSecondsToStore(value as string | number);
      if (seconds === undefined) throw new AiError("timeout_out_of_range");
      return seconds;
    }),
    optional(input, "creativity", (value) => oneOf(value, AI_CREATIVITY_STEPS, "Choose one of the three creativity steps.")),
    optional(input, "monthly_request_limit", monthlyLimit),
    optional(input, "guidance", (value) => {
      if (typeof value !== "string") throw new AiError("guidance_too_long");
      return aiGuidanceOverrideToStore(value) ?? "";
    })
  ] as const;
  const names = ["address", "model", "thinking", "timeout_seconds", "creativity", "monthly_request_limit", "guidance"] as const;
  let next: AiSectionValues = { ...base, provider };
  fields.forEach((field, index) => {
    if (field === undefined) return;
    next = field === "removed" || Object.values(field)[0] === "" ? (without(next, names[index]!) as AiSectionValues) : { ...next, ...field };
  });
  return {
    ...next,
    ...(Object.hasOwn(input, "key_for") ? { key_for: keyFor(input["key_for"]) } : {}),
    enabled: Object.hasOwn(input, "enabled") ? flag(input["enabled"]) : current.enabled,
    only_promise_from_facts: Object.hasOwn(input, "only_promise_from_facts") ? flag(input["only_promise_from_facts"]) : current.only_promise_from_facts
  };
}

/** Where a key saved now would belong, or undefined while there is no usable address. */
export function aiKeyScopeOf(values: AiSectionValues): string | undefined {
  try {
    return aiKeyScope(values);
  } catch {
    return undefined;
  }
}

/** Whether a key typed for `seen` belongs to the provider and address of the record being saved. */
function keyIsFor(seen: AiSectionValues["key_for"], scope: string): boolean {
  if (seen === undefined || !AI_PROVIDER_KINDS.includes(seen.provider as AiProviderKind)) return false;
  try {
    return aiKeyScope({ provider: seen.provider as AiProviderKind, address: seen.address }) === scope;
  } catch {
    return false;
  }
}

/** Everything a connection test depends on besides the key. */
function tested(values: AiSectionValues): string {
  return `${aiConnectionFingerprint(aiSettingsFrom(values))}|${values.timeout_seconds ?? ""}`;
}

/**
 * Changes whenever anything that shapes a request or a draft changes, the key included.
 * A test or sample started under one stamp is not current under another.
 */
export function aiSettingsStamp(values: AiSectionValues): string {
  const shape = [tested(values), values.key_id ?? "", values.key_scope ?? "", values.guidance ?? "", values.only_promise_from_facts, values.monthly_request_limit ?? ""];
  return createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 24);
}

/** Changes when the model list could be different: another service, address or key. */
export function aiListStamp(values: AiSectionValues): string {
  const where = aiKeyScopeOf(values) ?? `?${values.provider}|${values.address ?? ""}`;
  return createHash("sha256").update(JSON.stringify([where, values.key_id ?? ""])).digest("hex").slice(0, 24);
}

export type AiMissing = "address" | "key" | "model";
const MISSING_WORDS: Record<AiMissing, string> = { address: "add the server address", key: "add an API key", model: "choose a model" };

/** What AI still needs before it can write, in the order the screen asks for it. */
export function aiMissing(values: AiSectionValues, hasKey: boolean, allowPrivate: boolean): AiMissing[] {
  const traits = AI_PROVIDER_TRAITS[values.provider];
  let reachable = true;
  try {
    aiBaseAddress(values, { allowPrivateNetworks: allowPrivate });
  } catch {
    reachable = false;
  }
  return [
    ...(reachable ? [] : ["address" as const]),
    ...(traits.key === "required" && !hasKey ? ["key" as const] : []),
    ...(values.model ? [] : ["model" as const])
  ];
}

/** "Add an API key and choose a model", from the list of what is missing. */
export function aiMissingWords(missing: AiMissing[]): string {
  const words = missing.map((name) => MISSING_WORDS[name]);
  const joined = words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0] ?? "";
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

/**
 * What a save clears in the same step. The key goes when it no longer belongs to the saved
 * provider and address, the saved test goes when the key or anything tested changed, and
 * switching on is refused while something is missing.
 */
export function afterAiSave(
  { before, after: sent, secrets }: { before: AiSectionValues; after: AiSectionValues; secrets: Record<string, "set" | "removed"> },
  allowPrivate: boolean
): SettingsSectionEdit<AiSectionValues> | undefined {
  const seen = sent.key_for;
  const after = without(sent, "key_for") as AiSectionValues;
  const scope = aiKeyScopeOf(after);
  const touched = secrets["api_key"];
  if (touched === "set") {
    if (AI_PROVIDER_TRAITS[after.provider].key === "none") throw new SettingsError("The local model needs no key, so none is saved.");
    if (scope === undefined) throw new SettingsError("Add the address first, then the key.");
    // Checked against the record this very save commits, so it holds on every retry after another save got in first.
    if (seen === undefined) {
      throw new SettingsError("The API key was not saved, because it did not say which service it is for. Reload this page and enter it again.", "ai_key_unbound", 409);
    }
    if (!keyIsFor(seen, scope)) {
      throw new SettingsError(
        "The API key was not saved, because the service or address on this screen is no longer the one that is saved. Check the server address, then enter the key again.",
        "ai_key_scope_changed",
        409
      );
    }
  }
  const orphaned = touched === undefined && before.key_scope !== undefined && before.key_scope !== scope;
  const keyChanged = touched !== undefined || orphaned;
  const hasKey = touched === "set" || (!keyChanged && before.key_scope !== undefined);
  if (after.enabled && !before.enabled) {
    const missing = aiMissing(after, hasKey, allowPrivate);
    if (missing.length > 0) throw new SettingsError(`AI cannot be switched on yet. ${aiMissingWords(missing)} first.`, "ai_not_ready");
  }
  const dropTest = after.last_test !== undefined && (keyChanged || tested(before) !== tested(after));
  if (!keyChanged && !dropTest && seen === undefined) return undefined;
  const kept = dropTest ? (without(after, "last_test") as AiSectionValues) : after;
  const values: AiSectionValues = !keyChanged
    ? kept
    : { ...(without(kept, "key_scope", "key_id") as AiSectionValues), ...(touched === "set" && scope !== undefined ? { key_scope: scope, key_id: randomUUID() } : {}) };
  return { values, ...(orphaned ? { secrets: { api_key: null } } : {}) };
}
