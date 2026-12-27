import {
  SecretStorageUnavailableError,
  type SealedSecret,
  type SecretBox
} from "./secrets.js";
import {
  SettingsError,
  type RegisteredSettingsSection,
  type SecretPresence,
  type SecretReading,
  type SettingsSectionEdit,
  type SettingsValues as Values
} from "./settings-section.js";
import type { SecretState } from "./settings-status.js";

const MAX_SECRET_CHARACTERS = 4096;
/** Shorter secrets show no last characters: four would give too much away. */
const MIN_CHARACTERS_FOR_LAST4 = 12;

export interface StoredSettingsSection {
  values: Values;
  secrets?: Record<string, { sealed: SealedSecret; updated_at: string }>;
  updated_at: string;
}

export interface SettingsState {
  version: 1;
  sections: Record<string, StoredSettingsSection>;
}

export function isPlainObject(value: unknown): value is Values {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function declared(section: RegisteredSettingsSection, name: string): void {
  if (!Object.hasOwn(section.secrets ?? {}, name)) throw new Error(`${section.id} has no secret named ${name}`);
}

/** One stored secret, opened. A value that cannot be opened is reported, never treated as absent. */
export function readStoredSecret(
  box: SecretBox,
  section: RegisteredSettingsSection,
  stored: StoredSettingsSection | undefined,
  name: string
): SecretReading {
  declared(section, name);
  const sealed = stored?.secrets?.[name]?.sealed;
  if (!sealed) return { state: "missing" };
  try {
    return { state: "saved", value: box.open(`${section.id}.${name}`, sealed) };
  } catch {
    return { state: "unreadable" };
  }
}

export function secretPresence(
  box: SecretBox,
  section: RegisteredSettingsSection,
  stored: StoredSettingsSection | undefined
): Record<string, SecretPresence> {
  return Object.fromEntries(
    Object.keys(section.secrets ?? {}).map((name) => [name, readStoredSecret(box, section, stored, name).state])
  );
}

/** What a section may know about its secrets. The ending is kept back for internal ones. */
export function secretStates(
  box: SecretBox,
  section: RegisteredSettingsSection,
  stored: StoredSettingsSection | undefined
): Record<string, SecretState> {
  return Object.fromEntries(Object.entries(section.secrets ?? {}).map(([name, definition]): [string, SecretState] => {
    const reading = readStoredSecret(box, section, stored, name);
    if (reading.state === "missing") return [name, { set: false }];
    if (reading.state === "unreadable") return [name, { set: false, unreadable: true }];
    return [name, !definition.internal && reading.value.length >= MIN_CHARACTERS_FOR_LAST4
      ? { set: true, last4: reading.value.slice(-4) }
      : { set: true }];
  }));
}

/** The secrets an owner's save may carry: declared, not internal, trimmed, not empty. */
export function ownerSecrets(section: RegisteredSettingsSection, input: unknown): Record<string, string | null> {
  if (!isPlainObject(input)) throw new SettingsError("Secrets must be an object.");
  return Object.fromEntries(Object.entries(input).map(([name, value]): [string, string | null] => {
    const definition = Object.hasOwn(section.secrets ?? {}, name) ? section.secrets?.[name] : undefined;
    if (!definition || definition.internal) throw new SettingsError("That value cannot be saved here.");
    if (value === null) return [name, null];
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) throw new SettingsError(`Enter the ${definition.label}.`);
    if (text.length > MAX_SECRET_CHARACTERS) throw new SettingsError(`The ${definition.label} is too long.`);
    return [name, text];
  }));
}

function seal(box: SecretBox, purpose: string, text: string): SealedSecret {
  try {
    return box.seal(purpose, text);
  } catch (error) {
    if (error instanceof SecretStorageUnavailableError) {
      throw new SettingsError(error.message, "secret_storage_unavailable", 409);
    }
    throw error;
  }
}

/** The stored record with an edit applied. Nothing is written here. */
export function applyEdit(
  box: SecretBox,
  section: RegisteredSettingsSection,
  stored: Omit<StoredSettingsSection, "updated_at"> | undefined,
  edit: SettingsSectionEdit<Values>,
  at: string
): Omit<StoredSettingsSection, "updated_at"> {
  const values = edit.values === undefined ? stored?.values ?? {} : structuredClone(edit.values) as unknown;
  if (!isPlainObject(values)) throw new Error(`Settings section ${section.id} must keep its values an object`);
  const secrets = new Map(Object.entries(stored?.secrets ?? {}));
  for (const [name, value] of Object.entries(edit.secrets ?? {})) {
    declared(section, name);
    if (value === null) {
      secrets.delete(name);
    } else if (typeof value !== "string" || value === "") {
      throw new Error("A secret cannot be empty");
    } else {
      secrets.set(name, { sealed: seal(box, `${section.id}.${name}`, value), updated_at: at });
    }
  }
  return { values, ...(secrets.size > 0 ? { secrets: Object.fromEntries(secrets) } : {}) };
}
