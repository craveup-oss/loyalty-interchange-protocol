import { isDeepStrictEqual } from "node:util";
import { assertSections } from "./settings-registration.js";
import type { AsyncStateStore } from "@loyalty-interchange/storage";
import type { SecretBox, SecretStorageStatus } from "./secrets.js";
import {
  applyEdit,
  isPlainObject,
  ownerSecrets,
  readStoredSecret,
  secretPresence,
  secretStates,
  type SettingsState,
  type StoredSettingsSection
} from "./settings-record.js";
import {
  SettingsError,
  type RegisteredSettingsSection,
  type SettingsPublicResponse,
  type SettingsSectionEdit,
  type SettingsSectionSnapshot,
  type SettingsSectionStore,
  type SettingsValues as Values
} from "./settings-section.js";
import { sectionStatus, type SecretState, type SectionStatus } from "./settings-status.js";

export * from "./settings-section.js";
export type { SettingsState, StoredSettingsSection } from "./settings-record.js";

/** How often one change is tried while other servers keep saving first. */
const SAVE_ATTEMPTS = 4;
/**
 * Server code, such as a sign-in callback, cannot ask anyone to try again: what it holds
 * exists once. It waits a little between tries and keeps going for longer than a save.
 */
const SERVER_CHANGE_ATTEMPTS = 24;
const RETRY_WAIT_MS = 40;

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

/** A section's own route, ready to answer. */
export interface SettingsPublicEndpoint {
  sectionId: string;
  method: string;
  path: string;
  respond(query: URLSearchParams): Promise<SettingsPublicResponse>;
}

export interface SettingsServiceOptions {
  store: AsyncStateStore<SettingsState>;
  secrets: SecretBox;
  sections: RegisteredSettingsSection[];
  /** Stores that live and end with these settings, such as a section's own counters. */
  closeWith?: Array<{ close(): Promise<void> }>;
  reset?: boolean;
  now?: () => Date;
}

export { SETTINGS_CONNECT_BASE } from "./settings-registration.js";

export class SettingsService {
  private readonly store: AsyncStateStore<SettingsState>;
  private readonly secrets: SecretBox;
  private readonly sections: Map<string, RegisteredSettingsSection>;
  private readonly now: () => Date;
  private readonly closeWith: Array<{ close(): Promise<void> }>;
  private state: SettingsState;
  private revision: number;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(options: SettingsServiceOptions, state: SettingsState, revision: number) {
    this.store = options.store;
    this.secrets = options.secrets;
    this.sections = new Map(options.sections.map((section) => [section.id, section]));
    this.now = options.now ?? (() => new Date());
    this.closeWith = options.closeWith ?? [];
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
      for (const resource of options.closeWith ?? []) await resource.close();
      throw error;
    }
  }

  public sectionIds(): string[] {
    return [...this.sections.keys()];
  }

  public actionNames(sectionId: string): string[] {
    return Object.keys(this.definition(sectionId).actions ?? {});
  }

  public currentRevision(): number {
    return this.revision;
  }

  /** The section's current values, as last loaded or saved by this server. */
  public read<T extends object>(sectionId: string): T {
    const section = this.definition(sectionId);
    return structuredClone({
      ...section.defaults(),
      ...this.state.sections[sectionId]?.values
    }) as unknown as T;
  }

  /**
   * The decrypted secret as this server last read it, or undefined. Another server's save
   * may be newer: anything that leaves the server uses `section(id).readSecret`, which reads
   * again and tells missing from unreadable.
   */
  public secret(sectionId: string, name: string): string | undefined {
    const section = this.definition(sectionId);
    if (!Object.hasOwn(section.secrets ?? {}, name)) return undefined;
    const reading = readStoredSecret(this.secrets, section, this.state.sections[sectionId], name);
    return reading.state === "saved" ? reading.value : undefined;
  }

  /** A section's stored record for server code: fresh reads, and changes on top of the latest record. */
  public section<T extends object>(sectionId: string): SettingsSectionStore<T> {
    const section = this.definition(sectionId);
    const fresh = <R>(read: () => R): Promise<R> => this.enqueue(async () => {
      await this.reload();
      return read();
    });
    const store: SettingsSectionStore<Values> = {
      values: () => fresh(() => this.read<Values>(sectionId)),
      readSecret: (name) => fresh(() => readStoredSecret(this.secrets, section, this.state.sections[sectionId], name)),
      change: (edit) => this.edit(section, (stored) => edit({
        values: structuredClone({ ...section.defaults(), ...stored?.values }),
        secrets: secretPresence(this.secrets, section, stored)
      }))
    };
    return store as unknown as SettingsSectionStore<T>;
  }

  /** Every section's own routes. Nobody is signed in on them. */
  public publicRoutes(): SettingsPublicEndpoint[] {
    return [...this.sections.values()].flatMap((section) => (section.routes ?? []).map((route) => ({
      sectionId: section.id,
      method: route.method,
      path: route.path,
      respond: (query: URLSearchParams) => route.handle({ query, store: this.section<Values>(section.id) })
    })));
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
    return this.render(this.capture(this.definition(sectionId)));
  }

  private capture(section: RegisteredSettingsSection): CapturedSection {
    return { section, snapshot: this.snapshot(section), updatedAt: this.state.sections[section.id]?.updated_at };
  }

  /**
   * The section as stored now, with the revision it is read at taken in the same step. Read
   * again, so a server that fell behind never answers with a revision lower than one a
   * browser has already seen.
   */
  private async answer(sectionId: string): Promise<SettingsSectionAnswer> {
    const section = this.definition(sectionId);
    const read = await this.enqueue(async () => {
      // What this server holds is what it last stored or read. If reading again fails, a save
      // that was just stored is still answered as saved, with that.
      await this.reload().catch(() => undefined);
      return { revision: this.revision, captured: this.capture(section) };
    });
    return { revision: read.revision, section: await this.render(read.captured) };
  }

  private async render({ section, snapshot, updatedAt }: CapturedSection): Promise<SettingsSectionView> {
    const info = await section.info?.(snapshot);
    // Internal secrets are the server's own: no reader sees them. Only a required one shows, as a problem.
    const shown = Object.entries(section.secrets ?? {}).filter(([, definition]) => !definition.internal);
    return {
      values: snapshot.values,
      secrets: Object.fromEntries(shown.map(([name]) => [name, snapshot.secrets[name]!])),
      status: sectionStatus({
        facts: await section.facts(snapshot),
        secrets: Object.entries(section.secrets ?? {})
          .filter(([, definition]) => !definition.internal || definition.required === true)
          .map(([name, definition]) => ({
            label: definition.label,
            required: definition.required === true,
            state: snapshot.secrets[name]!,
            ...(definition.fix !== undefined ? { fix: definition.fix } : {}),
            ...(definition.internal ? { internal: true } : {})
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
    const section = this.definition(sectionId);
    if (!isPlainObject(input) || Object.keys(input).some((key) => key !== "values" && key !== "secrets")) {
      throw new SettingsError("Send the values or secrets to save.");
    }
    const { values } = input;
    if (values === undefined && input["secrets"] === undefined) throw new SettingsError("There is nothing to save.");
    if (values !== undefined && !isPlainObject(values)) throw new SettingsError("Values must be an object.");
    const secrets = input["secrets"] === undefined ? {} : ownerSecrets(section, input["secrets"]);
    const touched = Object.fromEntries(
      Object.entries(secrets).map(([name, value]): [string, "set" | "removed"] => [name, value === null ? "removed" : "set"])
    );
    await this.commit((state) => {
      const at = this.now().toISOString();
      const stored = state.sections[sectionId];
      const before = { ...section.defaults(), ...stored?.values };
      const after = values === undefined ? before : this.validated(section, values, before);
      const saved = applyEdit(this.secrets, section, stored, { ...(values === undefined ? {} : { values: after }), secrets }, at);
      const more = section.afterSave?.({ before: structuredClone(before), after: structuredClone(after), secrets: touched });
      return this.withSection(state, sectionId, more ? applyEdit(this.secrets, section, saved, more, at) : saved);
    });
    return this.answer(sectionId);
  }

  public async run(
    sectionId: string,
    action: string,
    input: unknown,
    actor: string
  ): Promise<SettingsSectionAnswer & { result: unknown }> {
    const section = this.definition(sectionId);
    const handler = Object.hasOwn(section.actions ?? {}, action) ? section.actions?.[action] : undefined;
    if (!handler) throw new SettingsError("That action does not exist.", "not_found", 404);
    if (input !== undefined && !isPlainObject(input)) throw new SettingsError("Send an object.");
    const snapshot = await this.enqueue(async () => {
      await this.reload();
      return this.snapshot(section);
    });
    const result = await handler({
      ...snapshot,
      input: input ?? {},
      actor,
      change: (update) => this.edit(section, (stored) => ({
        values: update({ ...section.defaults(), ...structuredClone(stored?.values) })
      })),
      store: this.section<Values>(sectionId)
    });
    return { result, ...await this.answer(sectionId) };
  }

  public async close(): Promise<void> {
    await this.store.close();
    for (const resource of this.closeWith) await resource.close();
  }

  /**
   * Applies an edit to the latest stored record and resolves to the values stored. An edit
   * that changes nothing writes nothing, so the revision only moves when something did.
   */
  private async edit(
    section: RegisteredSettingsSection,
    build: (stored: StoredSettingsSection | undefined) => SettingsSectionEdit<Values>
  ): Promise<Values> {
    let next: Values = {};
    await this.commit((state) => {
      const stored = state.sections[section.id];
      const record = applyEdit(this.secrets, section, stored, build(stored), this.now().toISOString());
      next = record.values;
      const same = isDeepStrictEqual(record.values, stored?.values ?? {}) && isDeepStrictEqual(record.secrets, stored?.secrets);
      return same ? state : this.withSection(state, section.id, record);
    }, SERVER_CHANGE_ATTEMPTS);
    return structuredClone({ ...section.defaults(), ...next });
  }

  private definition(sectionId: string): RegisteredSettingsSection {
    const section = this.sections.get(sectionId);
    if (!section) throw new SettingsError("That settings section does not exist.", "not_found", 404);
    return section;
  }

  private snapshot(section: RegisteredSettingsSection): SettingsSectionSnapshot<Values> {
    return {
      values: this.read<Values>(section.id),
      secrets: secretStates(this.secrets, section, this.state.sections[section.id])
    };
  }

  private validated(section: RegisteredSettingsSection, input: Values, current: Values): Values {
    const next = structuredClone(section.validate(input, current)) as unknown;
    if (!isPlainObject(next)) throw new Error(`Settings section ${section.id} must validate to an object`);
    return next;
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

  /**
   * In-memory state changes only after the store has accepted the write. An owner's save
   * tries a few times at once; server code reads first, waits between tries and tries longer.
   */
  private commit(change: (state: SettingsState) => SettingsState, attempts = SAVE_ATTEMPTS): Promise<void> {
    const patient = attempts > SAVE_ATTEMPTS;
    return this.enqueue(async () => {
      if (patient) await this.reload();
      for (let attempt = 1; ; attempt += 1) {
        try {
          const next = change(this.state);
          return next === this.state ? undefined : await this.persist(next);
        } catch (error) {
          if (!(error instanceof Error) || error.name !== "StateRevisionConflictError") throw error;
          if (attempt === attempts) {
            await this.reload();
            throw new SettingsError("Settings were changed somewhere else. Try again.", "settings_conflict", 409);
          }
          if (patient) await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(RETRY_WAIT_MS, 2 ** attempt)));
          // Another server saved first: apply the change on top of its state.
          await this.reload();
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
