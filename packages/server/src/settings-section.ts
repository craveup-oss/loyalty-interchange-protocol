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
  /**
   * The section cannot work without it while switched on. Settings then shows
   * a problem when it is missing or unreadable, for an internal secret too.
   */
  required?: boolean;
  /**
   * Kept by the server alone, such as a token another service issued. The
   * Settings API never lists it, not even as "saved", and refuses to write it.
   * Sections see whether it is there in `secrets`; only server code reads it.
   */
  internal?: boolean;
  /**
   * What the owner does when this secret is missing or cannot be read, such as
   * "Connect Google again." Give one for a required internal secret, which
   * nobody can type in. Left out, Settings asks for the value to be entered.
   */
  fix?: string;
}

/** A stored secret as server code reads it. "unreadable": saved, but the current secret key cannot open it. */
export type SecretReading =
  | { state: "missing" }
  | { state: "saved"; value: string }
  | { state: "unreadable" };

export type SecretPresence = SecretReading["state"];

/** What to store. Left-out parts stay as they are. */
export interface SettingsSectionEdit<T> {
  values?: T;
  /** Text saves a secret, null removes it. Any secret the section declares, internal ones included. */
  secrets?: Record<string, string | null>;
}

/** The latest stored record, as an edit sees it. */
export interface SettingsStoredSection<T> {
  values: T;
  /** Every secret the section declares, internal ones included. */
  secrets: Record<string, SecretPresence>;
}

/**
 * A section's stored record for server code that is neither a save nor an
 * action, such as a sign-in callback or a background sender. Reads come from
 * the store, not from this server's memory.
 */
export interface SettingsSectionStore<T> {
  values(): Promise<T>;
  readSecret(name: string): Promise<SecretReading>;
  /**
   * Changes values and secrets in one step on top of the latest stored record.
   * `edit` may run more than once when another server saves first, so it must
   * only compute. Throw from it to store nothing. Resolves to the stored values.
   */
  change(edit: (current: SettingsStoredSection<T>) => SettingsSectionEdit<T>): Promise<T>;
}

/** An owner's save, as the section's `afterSave` sees it. */
export interface SettingsSaveChange<T> {
  before: T;
  /** The values after validation. */
  after: T;
  /** The secrets this save sets or removes. A name that is absent was not touched. */
  secrets: Record<string, "set" | "removed">;
}

/**
 * What a section's own route answers: a small page, or a redirect back into
 * Admin. A redirect is a path of this server, such as "/admin/?section=google".
 * Where the server is mounted is added for it; a section never adds a prefix.
 */
export type SettingsPublicResponse = { status: number; html: string } | { redirect: string };

/**
 * A route of the section's own, outside the Settings API, for a browser that
 * arrives from another site (a sign-in callback). Nobody is signed in on it:
 * the Admin cookie is not sent on such an arrival. The handler must prove the
 * request itself, for example with a signed `state`. It is rate limited like
 * the rest of the API. Whatever it throws, the browser gets a plain page with
 * a way back to the section, showing the sentence of a typed connector error
 * and nothing of any other.
 */
export interface SettingsPublicRoute<T> {
  method: "GET";
  /**
   * An exact path under /admin/api/v1/connect/<section-id>/, in lower-case
   * letters, digits and dashes, such as /admin/api/v1/connect/google/callback.
   */
  path: string;
  handle(request: { query: URLSearchParams; store: SettingsSectionStore<T> }): Promise<SettingsPublicResponse>;
}

export interface SettingsSectionSnapshot<T> {
  values: T;
  secrets: Record<string, SecretState>;
}

/**
 * What an action is handed. `values` and `secrets` are read from the store as
 * the action starts. A secret itself is read with `store.readSecret`.
 */
export interface SettingsActionContext<T> extends SettingsSectionSnapshot<T> {
  input: Record<string, unknown>;
  actor: string;
  /**
   * The only way an action saves: what it learned goes on top of whatever is
   * stored by then, so a change the owner made while the action ran is kept.
   * Throw from `update` to save nothing.
   */
  change(update: (current: T) => T): Promise<T>;
  /** The whole stored record: read a secret with its state, or change values and secrets together. */
  store: SettingsSectionStore<T>;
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
  /**
   * Runs inside an owner's save, in the same step that stores it, and may add
   * to it: clear a secret that no longer fits, or drop a value that went stale.
   * Only for saves through the Settings API, never for `store.change` or an
   * action. It may run more than once, so it must only compute.
   */
  afterSave?(change: SettingsSaveChange<T>): SettingsSectionEdit<T> | undefined;
  /** Routes of the section's own. See SettingsPublicRoute. */
  routes?: Array<SettingsPublicRoute<T>>;
  /** Buttons such as "Send a test": POST /admin/api/v1/settings/<id>/<action>. */
  actions?: Record<string, (context: SettingsActionContext<T>) => Promise<unknown>>;
}

export type RegisteredSettingsSection = SettingsSection<SettingsValues>;

/** Registers a typed section. The service only ever hands it its own values. */
export function settingsSection<T extends object>(section: SettingsSection<T>): RegisteredSettingsSection {
  return section as unknown as RegisteredSettingsSection;
}

