import { createContext } from "react";
import type { AiProviderKind } from "./ai.js";

export interface SaveQueue {
  /** Follows one save until it ends, either way. */
  track<T>(save: Promise<T>): Promise<T>;
  /** A field offers to hand over typed text when asked. Returns how to withdraw the offer. */
  onFlush(flush: () => void): () => void;
  /** Hands over everything typed and waits for every save, so a test runs on what the owner sees. */
  settle(): Promise<void>;
}

export function createSaveQueue(): SaveQueue {
  const running = new Set<Promise<unknown>>();
  const flushers = new Set<() => void>();
  return {
    track(save) {
      const followed = save.then(() => undefined, () => undefined).finally(() => running.delete(followed));
      running.add(followed);
      return save;
    },
    onFlush(flush) {
      flushers.add(flush);
      return () => { flushers.delete(flush); };
    },
    async settle() {
      for (const flush of flushers) flush();
      while (running.size > 0) await Promise.all(running);
    }
  };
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
