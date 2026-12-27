import { describe, expect, it } from "vitest";
import { createPendingChoice, createSaveQueue } from "./saves.js";

describe("saves still on their way", () => {
  it("are all waited for, including one a field starts when asked to hand over its text", async () => {
    const queue = createSaveQueue();
    const done: string[] = [];
    const later = (name: string, ms: number) => new Promise<void>((resolve) => setTimeout(() => { done.push(name); resolve(); }, ms));
    void queue.track(later("switch", 5));
    queue.onFlush(() => { void queue.track(later("typed address", 10)); });

    await queue.settle();

    expect(done).toEqual(["switch", "typed address"]);
  });

  it("do not stop the wait when one fails, and a field that left no longer hands anything over", async () => {
    const queue = createSaveQueue();
    let flushed = 0;
    const forget = queue.onFlush(() => { flushed += 1; });
    forget();
    await expect(queue.track(Promise.reject(new Error("refused")))).rejects.toThrowError("refused");
    await expect(queue.settle()).resolves.toBeUndefined();
    expect(flushed).toBe(0);
  });
});

describe("a choice shown before the server has answered", () => {
  it("tells whoever listens, and stops when they leave", () => {
    const choice = createPendingChoice<string>();
    const seen: Array<string | undefined> = [];
    const leave = choice.subscribe(() => seen.push(choice.get()));
    choice.set("mistral");
    choice.set(undefined);
    leave();
    choice.set("anthropic");
    expect(seen).toEqual(["mistral", undefined]);
    expect(choice.get()).toBe("anthropic");
  });
});
