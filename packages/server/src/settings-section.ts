import type { SecretState, SectionFacts } from "./settings-status.js";

export type SettingsValues = Record<string, unknown>;

/** A refusal the owner can read. Sections throw it from validate and actions. */
export class SettingsError extends Error {
  public readonly code: string;
  public readonly status: number;

  public constructor(message: string, code = "validation_failed", status = 422) {
    super(message);
    this.name = "SettingsError";
    this.code = code;
    this.status = status;
  }
}

export interface SettingsSecretDefinition {
  /** How the owner knows this value, such as "API key". */
  label: string;
  /** The section cannot work without it while switched on. */
  required?: boolean;
}

export interface SettingsSectionSnapshot<T> {
  values: T;
  secrets: Record<string, SecretState>;
}

export interface SettingsActionContext<T> extends SettingsSectionSnapshot<T> {
  input: Record<string, unknown>;
  actor: string;
  /** The decrypted secret, for use on the server only. */
  secret(name: string): string | undefined;
  /** Saves values the action itself worked out, without owner validation. */
  save(values: T): Promise<void>;
  /**
   * Saves what the action learned on top of whatever is stored by then, so a
   * change the owner made while the action ran is kept. Throw from `update`
   * to save nothing.
   */
  change(update: (current: T) => T): Promise<T>;
}

/**
 * One Settings section. Its values are a small JSON object that must never
 * hold a secret or a guest's details: secrets go through `secrets`.
 */
export interface SettingsSection<T extends object> {
  id: string;
  defaults(): T;
  /** Returns the whole next object for an owner's change, or throws SettingsError. */
  validate(input: Record<string, unknown>, current: T): T;
  secrets?: Record<string, SettingsSecretDefinition>;
  facts(snapshot: SettingsSectionSnapshot<T>): SectionFacts | Promise<SectionFacts>;
  /** Read-only details for the section's own screen. */
  info?(snapshot: SettingsSectionSnapshot<T>): SettingsValues | Promise<SettingsValues>;
  /**
   * A few facts every Admin page needs, sent with each snapshot. Keep it
   * instant, and free of secrets and guest details.
   */
  shell?(snapshot: SettingsSectionSnapshot<T>): SettingsValues;
  /** Buttons such as "Send a test": POST /admin/api/v1/settings/<id>/<action>. */
  actions?: Record<string, (context: SettingsActionContext<T>) => Promise<unknown>>;
}

export type RegisteredSettingsSection = SettingsSection<SettingsValues>;

/** Registers a typed section. The service only ever hands it its own values. */
export function settingsSection<T extends object>(section: SettingsSection<T>): RegisteredSettingsSection {
  return section as unknown as RegisteredSettingsSection;
}

