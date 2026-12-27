import { createContext } from "react";
import type { SectionChange } from "../types.js";
import type { AiProviderKind } from "./ai.js";

/** Something on the screen that may hold text the server does not have yet. */
export interface SaveField {
  /** Hand over what is typed now, by starting its save. */
  flush(): void;
  /** Why this field shows something that is not saved and will not be, or undefined. */
  blocked(): string | undefined;
  /** Handed over after every other field has been saved: the API key, which belongs to the saved address. */
  late?: boolean;
}

export interface SaveQueue {
  /** Follows one save until it ends, either way. */
  track<T>(save: Promise<T>): Promise<T>;
  /** Returns how to leave. */
  register(field: SaveField): () => void;
  /**
   * Hands over everything typed, the key last, and waits for every save. Resolves to
   * undefined when the server now has what the owner sees, otherwise to the reason it
   * does not: a save failed meanwhile, or a field holds text it cannot save.
   */
  settle(): Promise<string | undefined>;
  /** The same, without the key. */
  settleFields(): Promise<string | undefined>;
  /** The same, handing nothing over: for requests nobody clicked for. */
  quiet(): Promise<string | undefined>;
}

export function createSaveQueue(): SaveQueue {
  const running = new Set<Promise<unknown>>();
  const fields = new Set<SaveField>();
  const failures: string[] = [];
  const idle = async (): Promise<void> => {
    while (running.size > 0) await Promise.all(running);
  };
  const round = async (from: number, late: boolean, flush: boolean): Promise<string | undefined> => {
    const mine = [...fields].filter((field) => (field.late === true) === late);
    if (flush) for (const field of mine) field.flush();
    await idle();
    const failed = failures[from];
    if (failed !== undefined) return `A change could not be saved. ${failed}`;
    return mine.map((field) => field.blocked()).find((why) => why !== undefined);
  };
  return {
    track(save) {
      const followed = save
        .then(() => undefined, (cause: unknown) => { failures.push(cause instanceof Error ? cause.message : "Try again."); })
        .finally(() => running.delete(followed));
      running.add(followed);
      return save;
    },
    register(field) {
      fields.add(field);
      return () => { fields.delete(field); };
    },
    async settle() {
      const from = failures.length;
      return await round(from, false, true) ?? await round(from, true, true);
    },
    settleFields: () => round(failures.length, false, true),
    async quiet() {
      const from = failures.length;
      return await round(from, false, false) ?? await round(from, true, false);
    }
  };
}

/**
 * Saves a key only once every other change has reached the server, and says which service
 * and address the owner was looking at. The server refuses the key if that is not what it
 * has saved, so a key never ends up belonging to another address than the one on screen.
 */
export async function saveKeyFor(
  queue: SaveQueue,
  seen: () => { provider: AiProviderKind; address?: string | undefined },
  save: (change: SectionChange) => Promise<unknown>,
  value: string | null
): Promise<unknown> {
  if (value === null) return save({ secrets: { api_key: null } });
  const why = await queue.settleFields();
  if (why) throw new Error(`${why} The key was not saved and is still in the field.`);
  const { provider, address } = seen();
  return save({ values: { key_for: { provider, address: address ?? "" } }, secrets: { api_key: value } });
}

export interface PendingChoice<T> {
  get(): T | undefined;
  set(value: T | undefined): void;
  subscribe(listener: () => void): () => void;
}

export function createPendingChoice<T>(): PendingChoice<T> {
  let value: T | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }
  };
}

/** The card just clicked, until the server confirms it. The side card reads it, so its facts follow the click at once. */
export const pendingProvider = createPendingChoice<AiProviderKind>();

export const AiSaves = createContext<SaveQueue>(createSaveQueue());
