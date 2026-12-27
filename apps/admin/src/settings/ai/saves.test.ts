import { describe, expect, it } from "vitest";
import { createPendingChoice, createSaveQueue, saveKeyFor, type SaveField } from "./saves.js";

const later = <T>(ms: number, value: T, log?: string[], name = ""): Promise<T> =>
  new Promise((resolve) => setTimeout(() => { log?.push(name); resolve(value); }, ms));
const failing = (ms: number, message: string): Promise<never> => new Promise((_resolve, reject) => setTimeout(() => reject(new Error(message)), ms));
const field = (more: Partial<SaveField> = {}): SaveField => ({ flush: () => undefined, blocked: () => undefined, ...more });

describe("saves still on their way", () => {
  it("are all waited for, including one a field starts when asked to hand over its text", async () => {
    const queue = createSaveQueue();
    const done: string[] = [];
    void queue.track(later(5, undefined, done, "switch"));
    queue.register(field({ flush: () => { void queue.track(later(10, undefined, done, "typed address")); } }));

    expect(await queue.settle()).toBeUndefined();

    expect(done).toEqual(["switch", "typed address"]);
  });

  it("report a save that failed while waiting, in the server's own words", async () => {
    const queue = createSaveQueue();
    queue.track(failing(5, "Set the timeout to a whole number of seconds from 5 to 600, or leave it empty.")).catch(() => undefined);
    expect(await queue.settle()).toBe("A change could not be saved. Set the timeout to a whole number of seconds from 5 to 600, or leave it empty.");
  });

  it("forget a failure the owner has already been shown, once the control went back", async () => {
    const queue = createSaveQueue();
    await queue.track(failing(1, "refused")).catch(() => undefined);
    expect(await queue.settle()).toBeUndefined();
  });

  it("report a field that holds text it will not save", async () => {
    const queue = createSaveQueue();
    const leave = queue.register(field({ blocked: () => "The server address on this screen is not saved. Correct it first." }));
    expect(await queue.settle()).toBe("The server address on this screen is not saved. Correct it first.");
    expect(await queue.settleFields()).toBe("The server address on this screen is not saved. Correct it first.");
    expect(await queue.quiet()).toBe("The server address on this screen is not saved. Correct it first.");
    leave();
    expect(await queue.settle()).toBeUndefined();
  });

  it("hand over the key last, and not at all when a field before it could not be saved", async () => {
    const order: string[] = [];
    const queue = createSaveQueue();
    queue.register(field({ late: true, flush: () => { order.push("key"); } }));
    queue.register(field({ flush: () => { order.push("address"); void queue.track(later(5, undefined, order, "address saved")); } }));
    expect(await queue.settle()).toBeUndefined();
    expect(order).toEqual(["address", "address saved", "key"]);

    const stuck = createSaveQueue();
    let keyFlushed = false;
    stuck.register(field({ late: true, flush: () => { keyFlushed = true; } }));
    stuck.register(field({ flush: () => { stuck.track(failing(2, "That address cannot be used.")).catch(() => undefined); } }));
    expect(await stuck.settle()).toBe("A change could not be saved. That address cannot be used.");
    expect(keyFlushed).toBe(false);
  });

  it("wait without handing anything over when nobody clicked", async () => {
    const queue = createSaveQueue();
    let flushed = false;
    queue.register(field({ flush: () => { flushed = true; } }));
    void queue.track(later(3, undefined));
    expect(await queue.quiet()).toBeUndefined();
    expect(flushed).toBe(false);
  });
});

describe("saving a key", () => {
  const seen = () => ({ provider: "openai-compatible" as const, address: "https://ai.example.test/v1" });
  const KEY = ["example", "key", "0001"].join("-");

  it("says which service and address the owner was looking at", async () => {
    const sent: unknown[] = [];
    await saveKeyFor(createSaveQueue(), seen, async (change) => { sent.push(change); }, KEY);
    expect(sent).toEqual([{ values: { key_for: { provider: "openai-compatible", address: "https://ai.example.test/v1" } }, secrets: { api_key: KEY } }]);
  });

  it("waits for an address change still on its way, and is for the address that was then saved", async () => {
    const queue = createSaveQueue();
    let address = "https://old.example.test/v1";
    const order: string[] = [];
    void queue.track(later(10, undefined).then(() => { address = "https://new.example.test/v1"; order.push("address saved"); }));

    await saveKeyFor(queue, () => ({ provider: "openai-compatible", address }), async (change) => { order.push(JSON.stringify(change.values)); }, KEY);

    expect(order).toEqual(["address saved", JSON.stringify({ key_for: { provider: "openai-compatible", address: "https://new.example.test/v1" } })]);
  });

  it("hands over a typed address first", async () => {
    const queue = createSaveQueue();
    const order: string[] = [];
    queue.register(field({ flush: () => { void queue.track(later(5, undefined, order, "address saved")); } }));
    await saveKeyFor(queue, seen, async () => { order.push("key saved"); }, KEY);
    expect(order).toEqual(["address saved", "key saved"]);
  });

  it("is not sent when the address save failed, or the address is not one, and says what to fix", async () => {
    const failed = createSaveQueue();
    failed.track(failing(5, "That address cannot be used.")).catch(() => undefined);
    const invalid = createSaveQueue();
    invalid.register(field({ blocked: () => "The server address on this screen is not saved. Correct it first." }));
    let sent = 0;
    const save = async () => { sent += 1; };

    await expect(saveKeyFor(failed, seen, save, KEY)).rejects.toThrowError("A change could not be saved. That address cannot be used. The key was not saved and is still in the field.");
    await expect(saveKeyFor(invalid, seen, save, KEY)).rejects.toThrowError("The server address on this screen is not saved. Correct it first. The key was not saved and is still in the field.");
    expect(sent).toBe(0);
  });

  it("removes a key without waiting for anything", async () => {
    const queue = createSaveQueue();
    queue.register(field({ blocked: () => "The server address on this screen is not saved. Correct it first." }));
    const sent: unknown[] = [];
    await saveKeyFor(queue, seen, async (change) => { sent.push(change); }, null);
    expect(sent).toEqual([{ secrets: { api_key: null } }]);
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
