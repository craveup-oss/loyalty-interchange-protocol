import { createContext } from "react";
import type { SectionChange } from "../types.js";
import { keyIsHeld, type AiProviderKind } from "./ai.js";

/** Something on the screen that may hold text the server does not have yet. */
export interface SaveField {
  /** Hand over what is typed now, by starting its save. Left out by a field nothing else may save. */
  flush?(): void;
  /** Why this field shows something that is not saved and will not be, or undefined. */
  blocked(): string | undefined;
  /** True for the API key field, which is left out of its own save. */
  key?: boolean;
}

export interface SaveQueue {
  /** Follows one save until it ends, either way. */
  track<T>(save: Promise<T>): Promise<T>;
  /** Returns how to leave. */
  register(field: SaveField): () => void;
  /**
   * Has every field save what is typed in it and waits for every save. Resolves to
   * undefined when the server now has what the owner sees, otherwise to the reason it
   * does not: a save failed meanwhile, or a field holds text that is not saved.
   */
  settle(): Promise<string | undefined>;
  /** The same, without asking the key field. */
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
  const round = async (flush: boolean, withKey: boolean): Promise<string | undefined> => {
    const from = failures.length;
    if (flush) for (const field of fields) field.flush?.();
    await idle();
    const failed = failures[from];
    if (failed !== undefined) return `A change could not be saved. ${failed}`;
    // The unsaved key is said last: what another field holds comes first.
    const asked = [...fields].filter((field) => withKey || !field.key).sort((a, b) => Number(a.key === true) - Number(b.key === true));
    return asked.map((field) => field.blocked()).find((why) => why !== undefined);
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
    settle: () => round(true, true),
    settleFields: () => round(true, false),
    quiet: () => round(false, true)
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

/**
 * The key field's say in a test, a sample or the model list. They never save a key: it has
 * its own Save button. While one is typed and not saved, they do not run.
 */
export function unsavedKeyField(typed: () => string): SaveField {
  return { key: true, blocked: () => (keyIsHeld(typed()) ? SAVE_KEY_FIRST : undefined) };
}

const SAVE_KEY_FIRST = "Save the API key first.";

/** Whether a message that began by saying the key is unsaved should go: no key is typed any more. */
export function noLongerTrue(message: string, keyHeld: boolean): boolean {
  return !keyHeld && message.startsWith(SAVE_KEY_FIRST);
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
  /**
   * Shows what is saved now: a save that changes nothing, whose answer is the saved settings.
   * Run after the server refused the key, so a screen that fell behind catches up.
   */
  readAgain: () => Promise<unknown> = async () => undefined
): Promise<unknown> {
  if (value === null) return save({ secrets: { api_key: null } });
  const why = await settledFor(queue, entered, saved, "fields");
  if (why === CHANGED_WHILE_WAITING) throw new Error(`${why} Check them, then save the key again. The key was not saved and is still in the field.`);
  // Typed text is cleared when the service or address on screen changes, so "still in the field" would not hold for long.
  if (why) throw new Error(`${why} The key was not saved. If you change the service or address to put this right, enter the key again.`);
  try {
    return await save({ values: { key_for: { provider: entered.provider, address: entered.address.trim() } }, secrets: { api_key: value } });
  } catch (refused) {
    // Never sent again by itself. Once the screen shows another service or address, the typed key is cleared (see keyStep).
    await readAgain().catch(() => undefined);
    throw refused;
  }
}

/** Said without "enter the key for this one": the new service may need none. */
export const KEY_CLEARED_BY_SERVICE = "The service changed, so the key you typed was cleared.";

export type KeyStep =
  | { do: "nothing" }
  | { do: "send"; value: string; for: Destination }
  | { do: "clear"; note: string };

/**
 * What to do with the text in the key field, asked on Save or Enter and whenever the screen
 * changes. Typed text belongs to the service and address on screen when typing began,
 * `typedFor`. Once the screen shows another, the text is cleared: it is never sent for
 * anything else.
 */
export function keyStep(typedFor: Destination | undefined, text: string, now: Destination): KeyStep {
  const value = text.trim();
  if (value === "") return { do: "nothing" };
  if (typedFor !== undefined && sameDestination(typedFor, now)) return { do: "send", value, for: typedFor };
  return typedFor !== undefined && typedFor.provider !== now.provider
    ? { do: "clear", note: KEY_CLEARED_BY_SERVICE }
    : { do: "clear", note: "The server address changed, so the key you typed was cleared. Enter the key for this address." };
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

/** True while a key is typed and not saved. */
export const AiKeyHeld = createContext(false);

/** What the screen shows now and what the server has, read at the moment of asking. */
export interface Destinations {
  onScreen(): Destination;
  saved(): Destination;
  /** Calls back after what is on screen may have changed. Returns how to stop. */
  subscribe(listener: () => void): () => void;
}

/**
 * What the server has. A save's answer arrives before the screen is drawn again, so the
 * answer counts until the next redraw and no longer: the page knows which answer is the
 * newest. The answer to a save that began before one already answered is ignored, so a
 * slow answer never replaces a newer one for whoever was waiting for it.
 */
export interface Latest<T> {
  get(): T;
  /** Call when a save begins, and pass the result on with its answer. */
  started(): number;
  answered(value: T, started: number): void;
  shown(value: T): void;
}

export function createLatest<T>(first: T): Latest<T> {
  let onScreen = first;
  let answer: { value: T } | undefined;
  let begun = 0;
  let newestAnswered = 0;
  return {
    get: () => (answer ? answer.value : onScreen),
    started: () => ++begun,
    answered(value, started) {
      if (started < newestAnswered) return;
      newestAnswered = started;
      answer = { value };
    },
    shown(value) {
      answer = undefined;
      onScreen = value;
    }
  };
}

const NOWHERE: Destination = { provider: "local", address: "" };
export const AiDestinations = createContext<Destinations>({ onScreen: () => NOWHERE, saved: () => NOWHERE, subscribe: () => () => undefined });
