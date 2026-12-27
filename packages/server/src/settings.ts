import type { AsyncStateStore } from "@loyalty-interchange/storage";
import {
  SecretStorageUnavailableError,
  type SealedSecret,
  type SecretBox,
  type SecretStorageStatus
} from "./secrets.js";
import {
  SettingsError,
  type RegisteredSettingsSection,
  type SettingsSectionSnapshot,
  type SettingsValues as Values
} from "./settings-section.js";
import { sectionStatus, type SecretState, type SectionStatus } from "./settings-status.js";

export * from "./settings-section.js";

const SECTION_ID = /^[a-z][a-z0-9-]{0,39}$/;
const SECRET_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_SECRET_CHARACTERS = 4096;
/** Shorter secrets show no last characters: four would give too much away. */
const MIN_CHARACTERS_FOR_LAST4 = 12;
/** How often one change is tried while other servers keep saving first. */
const SAVE_ATTEMPTS = 4;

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

/** One section together with the revision of the settings it was read at. */
export interface SettingsSectionAnswer {
  revision: number;
  section: SettingsSectionView;
}

interface CapturedSection {
  section: RegisteredSettingsSection;
  snapshot: SettingsSectionSnapshot<Values>;
  updatedAt: string | undefined;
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
    // Every section is read in one step with the revision, before anything slow is awaited.
    const read = await this.enqueue(async () => {
      await this.reload();
      return { revision: this.revision, captured: [...this.sections.values()].map((section) => this.capture(section)) };
    });
    const sections: Record<string, SettingsSectionView> = {};
    for (const captured of read.captured) sections[captured.section.id] = await this.render(captured);
    return { revision: read.revision, secret_storage: this.secrets.storage(), sections };
  }

  public sectionView(sectionId: string): Promise<SettingsSectionView> {
    return this.render(this.capture(this.section(sectionId)));
  }

  private capture(section: RegisteredSettingsSection): CapturedSection {
    return { section, snapshot: this.snapshot(section), updatedAt: this.state.sections[section.id]?.updated_at };
  }

  /** The section now, with the revision it is read at taken in the same step. */
  private async answer(sectionId: string): Promise<SettingsSectionAnswer> {
    const revision = this.revision;
    return { revision, section: await this.sectionView(sectionId) };
  }

  private async render({ section, snapshot, updatedAt }: CapturedSection): Promise<SettingsSectionView> {
    const info = await section.info?.(snapshot);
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

  /** What sections offer to every Admin page, merged into the Admin snapshot. */
  public shell(): Values {
    return Object.assign({}, ...[...this.sections.values()].map((section) => section.shell?.(this.snapshot(section))));
  }

  /** Saves an owner's change: `{ values?, secrets?: { name: text | null } }`. */
  public async update(sectionId: string, input: unknown): Promise<SettingsSectionAnswer> {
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
    return this.answer(sectionId);
  }

  public async run(
    sectionId: string,
    action: string,
    input: unknown,
    actor: string
  ): Promise<SettingsSectionAnswer & { result: unknown }> {
    const section = this.section(sectionId);
    const handler = Object.hasOwn(section.actions ?? {}, action) ? section.actions?.[action] : undefined;
    if (!handler) throw new SettingsError("That action does not exist.", "not_found", 404);
    if (input !== undefined && !isPlainObject(input)) throw new SettingsError("Send an object.");
    const result = await handler({
      ...this.snapshot(section),
      input: input ?? {},
      actor,
      secret: (name) => this.secret(sectionId, name),
      change: async (update) => {
        let next: Values = {};
        await this.commit((state) => {
          next = structuredClone(update({ ...section.defaults(), ...structuredClone(state.sections[sectionId]?.values) }));
          return this.withSection(state, sectionId, { ...state.sections[sectionId], values: next });
        });
        return structuredClone(next);
      }
    });
    return { result, ...await this.answer(sectionId) };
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
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await this.persist(change(this.state));
        } catch (error) {
          if (!(error instanceof Error) || error.name !== "StateRevisionConflictError") throw error;
          // Another server saved first: apply the change on top of its state.
          await this.reload();
          if (attempt === SAVE_ATTEMPTS) {
            throw new SettingsError("Settings were changed somewhere else. Try again.", "settings_conflict", 409);
          }
        }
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
