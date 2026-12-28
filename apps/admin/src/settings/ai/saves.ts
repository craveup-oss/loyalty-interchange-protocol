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

/** A provider and the address text beside it: what a key or a request is for. */
export interface Destination {
  provider: AiProviderKind;
  address: string;
}

export function sameDestination(a: Destination, b: Destination): boolean {
  return a.provider === b.provider && a.address.trim() === b.address.trim();
}

const CHANGED_WHILE_WAITING = "The service or address on this screen changed while this was waiting.";

/**
 * Hands over what is typed and waits. Resolves to undefined only when the server then has
 * exactly the provider and address that were on screen at the click, `clicked`, which the
 * caller reads before anything is awaited. Otherwise to the reason to stop.
 */
export async function settledFor(queue: SaveQueue, clicked: Destination, saved: () => Destination, how: "all" | "fields" = "all"): Promise<string | undefined> {
  const why = how === "fields" ? await queue.settleFields() : await queue.settle();
  if (why) return why;
  return sameDestination(clicked, saved()) ? undefined : CHANGED_WHILE_WAITING;
}

/**
 * Saves a key for the provider and address the owner was looking at when they entered it:
 * `entered` is read before anything is awaited. Every other change is saved first. If the
 * server then has another provider or address, the key is not sent; when it is sent it
 * says what it was entered for, and the server refuses it if its own record differs. After
 * a refusal the saved settings are read again, so the owner sees what the server has.
 */
export async function saveKeyFor(
  queue: SaveQueue,
  entered: Destination,
  saved: () => Destination,
  save: (change: SectionChange) => Promise<unknown>,
  value: string | null,
  /** Shows what is saved now. Run after the server refused the key, so a screen that fell behind catches up. */
  readAgain: () => Promise<unknown> = async () => undefined
): Promise<unknown> {
  if (value === null) return save({ secrets: { api_key: null } });
  const why = await settledFor(queue, entered, saved, "fields");
  if (why) throw new Error(`${why}${why === CHANGED_WHILE_WAITING ? " Check them, then save the key again." : ""} The key was not saved and is still in the field.`);
  try {
    return await save({ values: { key_for: { provider: entered.provider, address: entered.address.trim() } }, secrets: { api_key: value } });
  } catch (refused) {
    // The key stays in the field. It is never sent again by itself: the owner looks at what is saved and decides.
    await readAgain().catch(() => undefined);
    throw refused;
  }
}

/**
 * Whether leaving the key field may save what is in it. Only while the provider and address
 * are still the ones it was typed for: after that the owner saves it again themselves.
 */
export function mayAutoSubmitKey(typedFor: Destination | undefined, now: Destination): boolean {
  return typedFor !== undefined && sameDestination(typedFor, now);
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

/** What the screen shows now and what the server has, read at the moment of asking. */
export interface Destinations {
  onScreen(): Destination;
  saved(): Destination;
}

/**
 * What the server has. A save's answer arrives before the screen is drawn again with it,
 * so the answer counts until the screen shows something new.
 */
export interface Latest<T> {
  get(): T;
  answered(value: T): void;
  shown(value: T): void;
}

export function createLatest<T>(first: T): Latest<T> {
  let onScreen = first;
  let answer: { value: T } | undefined;
  return {
    get: () => (answer ? answer.value : onScreen),
    answered(value) { answer = { value }; },
    shown(value) {
      if (value !== onScreen) answer = undefined;
      onScreen = value;
    }
  };
}

const NOWHERE: Destination = { provider: "local", address: "" };
export const AiDestinations = createContext<Destinations>({ onScreen: () => NOWHERE, saved: () => NOWHERE });
