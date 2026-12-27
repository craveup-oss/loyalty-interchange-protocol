import type { AsyncStateStore } from "@loyalty-interchange/storage";
import {
  SecretStorageUnavailableError,
  type SealedSecret,
  type SecretBox,
  type SecretStorageStatus
} from "./secrets.js";
import {
  sectionStatus,
  type SecretState,
  type SectionFacts,
  type SectionStatus
} from "./settings-status.js";

const SECTION_ID = /^[a-z][a-z0-9-]{0,39}$/;
const SECRET_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_SECRET_CHARACTERS = 4096;
/** Shorter secrets show no last characters: four would give too much away. */
const MIN_CHARACTERS_FOR_LAST4 = 12;

type Values = Record<string, unknown>;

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
  info?(snapshot: SettingsSectionSnapshot<T>): Values | Promise<Values>;
  /** Buttons such as "Send a test": POST /admin/api/v1/settings/<id>/<action>. */
  actions?: Record<string, (context: SettingsActionContext<T>) => Promise<unknown>>;
}

export type RegisteredSettingsSection = SettingsSection<Values>;

/** Registers a typed section. The service only ever hands it its own values. */
export function settingsSection<T extends object>(section: SettingsSection<T>): RegisteredSettingsSection {
  return section as unknown as RegisteredSettingsSection;
}

export interface StoredSettingsSection {
  values: Values;
  secrets?: Record<string, { sealed: SealedSecret; updated_at: string }>;
  updated_at: string;
}

export interface SettingsState {
  version: 1;
  sections: Record<string, StoredSettingsSection>;
}

export interface SettingsSectionView {
  values: Values;
  secrets: Record<string, SecretState>;
  status: SectionStatus;
  info?: Values;
  updated_at?: string;
}

export interface SettingsView {
  revision: number;
  secret_storage: SecretStorageStatus;
  sections: Record<string, SettingsSectionView>;
}

export interface SettingsServiceOptions {
  store: AsyncStateStore<SettingsState>;
  secrets: SecretBox;
  sections: RegisteredSettingsSection[];
  reset?: boolean;
  now?: () => Date;
}

function isPlainObject(value: unknown): value is Values {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertSections(sections: RegisteredSettingsSection[]): void {
  const seen = new Set<string>();
  for (const section of sections) {
    if (!SECTION_ID.test(section.id)) throw new Error(`Invalid settings section id: ${section.id}`);
    if (seen.has(section.id)) throw new Error(`Settings section ${section.id} is registered more than once`);
    seen.add(section.id);
    for (const name of Object.keys(section.secrets ?? {})) {
      if (!SECRET_NAME.test(name)) throw new Error(`Invalid secret name in ${section.id}: ${name}`);
    }
    for (const name of Object.keys(section.actions ?? {})) {
      if (!SECTION_ID.test(name)) throw new Error(`Invalid action name in ${section.id}: ${name}`);
    }
  }
}

export class SettingsService {
  private readonly store: AsyncStateStore<SettingsState>;
  private readonly secrets: SecretBox;
  private readonly sections: Map<string, RegisteredSettingsSection>;
  private readonly now: () => Date;
  private state: SettingsState;
  private revision: number;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(options: SettingsServiceOptions, state: SettingsState, revision: number) {
    this.store = options.store;
    this.secrets = options.secrets;
    this.sections = new Map(options.sections.map((section) => [section.id, section]));
    this.now = options.now ?? (() => new Date());
    this.state = state;
    this.revision = revision;
  }

  public static async create(options: SettingsServiceOptions): Promise<SettingsService> {
    try {
      assertSections(options.sections);
      if (options.reset) await options.store.clear();
      const service = new SettingsService(options, { version: 1, sections: {} }, 0);
      await service.reload();
      return service;
    } catch (error) {
      await options.store.close();
      throw error;
    }
  }

  public sectionIds(): string[] {
    return [...this.sections.keys()];
  }

  public actionNames(sectionId: string): string[] {
    return Object.keys(this.section(sectionId).actions ?? {});
  }

  public currentRevision(): number {
    return this.revision;
  }

  /** The section's current values, as last loaded or saved by this server. */
  public read<T extends object>(sectionId: string): T {
    const section = this.section(sectionId);
    return structuredClone({
      ...section.defaults(),
      ...this.state.sections[sectionId]?.values
    }) as unknown as T;
  }

  /** The decrypted secret for server-side use. Never send it to a client. */
  public secret(sectionId: string, name: string): string | undefined {
    const sealed = this.state.sections[this.section(sectionId).id]?.secrets?.[name]?.sealed;
    if (!sealed) return undefined;
    try {
      return this.secrets.open(`${sectionId}.${name}`, sealed);
    } catch {
      return undefined;
    }
  }

  public async view(): Promise<SettingsView> {
    await this.enqueue(() => this.reload());
    const sections: Record<string, SettingsSectionView> = {};
    for (const id of this.sections.keys()) sections[id] = await this.sectionView(id);
    return { revision: this.revision, secret_storage: this.secrets.storage(), sections };
  }

  public async sectionView(sectionId: string): Promise<SettingsSectionView> {
    const section = this.section(sectionId);
    const snapshot = this.snapshot(section);
    const info = await section.info?.(snapshot);
    const updatedAt = this.state.sections[sectionId]?.updated_at;
    return {
      values: snapshot.values,
      secrets: snapshot.secrets,
      status: sectionStatus({
        facts: await section.facts(snapshot),
        secrets: Object.entries(section.secrets ?? {}).map(([name, definition]) => ({
          label: definition.label,
          required: definition.required === true,
          state: snapshot.secrets[name]!
        })),
        secretStorage: this.secrets.storage()
      }),
      ...(info ? { info } : {}),
      ...(updatedAt ? { updated_at: updatedAt } : {})
    };
  }

  /** Saves an owner's change: `{ values?, secrets?: { name: text | null } }`. */
  public async update(sectionId: string, input: unknown): Promise<SettingsSectionView> {
    const section = this.section(sectionId);
    if (!isPlainObject(input) || Object.keys(input).some((key) => key !== "values" && key !== "secrets")) {
      throw new SettingsError("Send the values or secrets to save.");
    }
    const { values, secrets } = input;
    if (values === undefined && secrets === undefined) throw new SettingsError("There is nothing to save.");
    if (values !== undefined && !isPlainObject(values)) throw new SettingsError("Values must be an object.");
    const sealed = secrets === undefined ? {} : this.sealSecrets(section, secrets);
    await this.commit((state) => {
      const stored = state.sections[sectionId];
      const nextValues = values === undefined
        ? stored?.values ?? {}
        : this.validated(section, values, { ...section.defaults(), ...stored?.values });
      const nextSecrets = Object.fromEntries(
        Object.entries({ ...stored?.secrets, ...sealed }).filter(([, entry]) => entry !== null)
      ) as NonNullable<StoredSettingsSection["secrets"]>;
      return this.withSection(state, sectionId, {
        values: nextValues,
        ...(Object.keys(nextSecrets).length > 0 ? { secrets: nextSecrets } : {})
      });
    });
    return this.sectionView(sectionId);
  }

  public async run(
    sectionId: string,
    action: string,
    input: unknown,
    actor: string
  ): Promise<{ result: unknown; section: SettingsSectionView }> {
    const section = this.section(sectionId);
    const handler = Object.hasOwn(section.actions ?? {}, action) ? section.actions?.[action] : undefined;
    if (!handler) throw new SettingsError("That action does not exist.", "not_found", 404);
    if (input !== undefined && !isPlainObject(input)) throw new SettingsError("Send an object.");
    const result = await handler({
      ...this.snapshot(section),
      input: input ?? {},
      actor,
      secret: (name) => this.secret(sectionId, name),
      save: (values) => this.commit((state) => this.withSection(state, sectionId, {
        ...state.sections[sectionId],
        values: structuredClone(values)
      }))
    });
    return { result, section: await this.sectionView(sectionId) };
  }

  public async close(): Promise<void> {
    await this.store.close();
  }

  private section(sectionId: string): RegisteredSettingsSection {
    const section = this.sections.get(sectionId);
    if (!section) throw new SettingsError("That settings section does not exist.", "not_found", 404);
    return section;
  }

  private snapshot(section: RegisteredSettingsSection): SettingsSectionSnapshot<Values> {
    const stored = this.state.sections[section.id]?.secrets ?? {};
    const secrets: Record<string, SecretState> = {};
    for (const name of Object.keys(section.secrets ?? {})) {
      const sealed = stored[name]?.sealed;
      if (!sealed) {
        secrets[name] = { set: false };
        continue;
      }
      try {
        const text = this.secrets.open(`${section.id}.${name}`, sealed);
        secrets[name] = text.length >= MIN_CHARACTERS_FOR_LAST4
          ? { set: true, last4: text.slice(-4) }
          : { set: true };
      } catch {
        secrets[name] = { set: false, unreadable: true };
      }
    }
    return { values: this.read<Values>(section.id), secrets };
  }

  private validated(section: RegisteredSettingsSection, input: Values, current: Values): Values {
    const next = structuredClone(section.validate(input, current)) as unknown;
    if (!isPlainObject(next)) throw new Error(`Settings section ${section.id} must validate to an object`);
    return next;
  }

  private sealSecrets(
    section: RegisteredSettingsSection,
    input: unknown
  ): Record<string, { sealed: SealedSecret; updated_at: string } | null> {
    if (!isPlainObject(input)) throw new SettingsError("Secrets must be an object.");
    const sealed: Record<string, { sealed: SealedSecret; updated_at: string } | null> = {};
    for (const [name, value] of Object.entries(input)) {
      const definition = Object.hasOwn(section.secrets ?? {}, name) ? section.secrets?.[name] : undefined;
      if (!definition) throw new SettingsError("That value cannot be saved here.");
      if (value === null) {
        sealed[name] = null;
        continue;
      }
      const text = typeof value === "string" ? value.trim() : "";
      if (!text) throw new SettingsError(`Enter the ${definition.label}.`);
      if (text.length > MAX_SECRET_CHARACTERS) throw new SettingsError(`The ${definition.label} is too long.`);
      try {
        sealed[name] = {
          sealed: this.secrets.seal(`${section.id}.${name}`, text),
          updated_at: this.now().toISOString()
        };
      } catch (error) {
        if (error instanceof SecretStorageUnavailableError) {
          throw new SettingsError(error.message, "secret_storage_unavailable", 409);
        }
        throw error;
      }
    }
    return sealed;
  }

  private withSection(
    state: SettingsState,
    sectionId: string,
    next: Omit<StoredSettingsSection, "updated_at">
  ): SettingsState {
    return {
      ...state,
      sections: { ...state.sections, [sectionId]: { ...next, updated_at: this.now().toISOString() } }
    };
  }

  /** In-memory state changes only after the store has accepted the write. */
  private commit(change: (state: SettingsState) => SettingsState): Promise<void> {
    return this.enqueue(async () => {
      try {
        await this.persist(change(this.state));
      } catch (error) {
        // Another server saved first: apply the change on top of its state.
        if (!(error instanceof Error) || error.name !== "StateRevisionConflictError") throw error;
        await this.reload();
        await this.persist(change(this.state));
      }
    });
  }

  private async persist(next: SettingsState): Promise<void> {
    this.revision = await this.store.save(next, this.revision);
    this.state = next;
  }

  private async reload(): Promise<void> {
    const loaded = await this.store.load();
    const state = loaded?.state ?? { version: 1 as const, sections: {} };
    if (state.version !== 1 || !isPlainObject(state.sections)) {
      throw new Error("Stored settings are in a format this version cannot read");
    }
    this.state = state;
    this.revision = loaded?.revision ?? 0;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
