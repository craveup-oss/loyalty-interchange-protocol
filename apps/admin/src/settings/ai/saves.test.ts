import { describe, expect, it } from "vitest";
import { createLatest, createPendingChoice, createSaveQueue, keyStep, noLongerTrue, unsavedKeyField, sameDestination, saveKeyFor, settledFor, type Destination, type SaveField } from "./saves.js";

const later = <T>(ms: number, value: T, log?: string[], name = ""): Promise<T> =>
  new Promise((resolve) => setTimeout(() => { log?.push(name); resolve(value); }, ms));
const failing = (ms: number, message: string): Promise<never> => new Promise((_resolve, reject) => setTimeout(() => reject(new Error(message)), ms));
const HOSTED = { provider: "openai-compatible" as const, address: "https://ai.example.test/v1" };
const KEY = ["example", "key", "0001"].join("-");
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

  it("say what another field holds before saying the key is unsaved, and leave the key out when asked to", async () => {
    const queue = createSaveQueue();
    const key = unsavedKeyField(() => KEY);
    expect(key.flush).toBeUndefined();
    queue.register(key);
    expect(await queue.settle()).toBe("Save the API key first.");
    expect(await queue.settleFields()).toBeUndefined();
    queue.register(field({ blocked: () => "The server address on this screen is not saved. Correct it first." }));
    expect(await queue.settle()).toBe("The server address on this screen is not saved. Correct it first.");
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
  const CHANGED = "The service or address on this screen changed while this was waiting. Check them, then save the key again. The key was not saved and is still in the field.";

  it("says which service and address the owner was looking at when they entered it", async () => {
    const sent: unknown[] = [];
    await saveKeyFor(createSaveQueue(), HOSTED, () => HOSTED, async (change) => { sent.push(change); }, KEY);
    expect(sent).toEqual([{ values: { key_for: HOSTED }, secrets: { api_key: KEY } }]);
  });

  it("waits for the typed address to be saved first, and is for that address", async () => {
    const queue = createSaveQueue();
    let saved = { ...HOSTED, address: "https://old.example.test/v1" };
    const order: string[] = [];
    queue.register(field({ flush: () => { void queue.track(later(5, undefined).then(() => { saved = HOSTED; order.push("address saved"); })); } }));

    await saveKeyFor(queue, HOSTED, () => saved, async (change) => { order.push(JSON.stringify(change.values)); }, KEY);

    expect(order).toEqual(["address saved", JSON.stringify({ key_for: HOSTED })]);
  });

  it("is not sent when the owner picked another provider while it waited", async () => {
    const queue = createSaveQueue();
    let saved: Destination = HOSTED;
    void queue.track(later(5, undefined).then(() => { saved = { provider: "mistral", address: "" }; }));
    let sent = 0;
    await expect(saveKeyFor(queue, HOSTED, () => saved, async () => { sent += 1; }, KEY)).rejects.toThrowError(CHANGED);
    expect(sent).toBe(0);
  });

  it("is not sent when the address changed while it waited", async () => {
    const queue = createSaveQueue();
    let saved: Destination = HOSTED;
    void queue.track(later(5, undefined).then(() => { saved = { ...HOSTED, address: "https://other.example.test/v1" }; }));
    let sent = 0;
    await expect(saveKeyFor(queue, HOSTED, () => saved, async () => { sent += 1; }, KEY)).rejects.toThrowError(CHANGED);
    expect(sent).toBe(0);
  });

  it("is not sent when the address save failed, or the address is not one, and says what to fix", async () => {
    const failed = createSaveQueue();
    failed.track(failing(5, "That address cannot be used.")).catch(() => undefined);
    const invalid = createSaveQueue();
    invalid.register(field({ blocked: () => "The server address on this screen is not saved. Correct it first." }));
    let sent = 0;
    const save = async () => { sent += 1; };

    await expect(saveKeyFor(failed, HOSTED, () => HOSTED, save, KEY)).rejects.toThrowError("A change could not be saved. That address cannot be used. The key was not saved. If you change the service or address to put this right, enter the key again.");
    await expect(saveKeyFor(invalid, HOSTED, () => HOSTED, save, KEY)).rejects.toThrowError("The server address on this screen is not saved. Correct it first. The key was not saved. If you change the service or address to put this right, enter the key again.");
    expect(sent).toBe(0);
  });

  it("reads the saved settings again when the server refuses it, and never sends it a second time", async () => {
    const did: string[] = [];
    const refuse = async () => { did.push("sent"); throw new Error("The API key was not saved, because the service or address on this screen is no longer the one that is saved."); };
    await expect(saveKeyFor(createSaveQueue(), HOSTED, () => HOSTED, refuse, KEY, async () => { did.push("read again"); }))
      .rejects.toThrowError("The API key was not saved, because the service or address on this screen is no longer the one that is saved.");
    expect(did).toEqual(["sent", "read again"]);
    // The refusal stands even when reading again fails.
    await expect(saveKeyFor(createSaveQueue(), HOSTED, () => HOSTED, refuse, KEY, async () => { throw new Error("offline"); })).rejects.toThrowError("The API key was not saved");
  });

  it("removes a key without waiting for anything", async () => {
    const queue = createSaveQueue();
    queue.register(field({ blocked: () => "The server address on this screen is not saved. Correct it first." }));
    const sent: unknown[] = [];
    await saveKeyFor(queue, HOSTED, () => HOSTED, async (change) => { sent.push(change); }, null);
    expect(sent).toEqual([{ secrets: { api_key: null } }]);
  });
});

describe("a typed key belongs to the service and address on screen when typing began", () => {
  const OTHER = { ...HOSTED, address: "https://other.example.test/v1" };
  const ADDRESS_NOTE = "The server address changed, so the key you typed was cleared. Enter the key for this address.";

  it("is sent for exactly that service and address", () => {
    expect(sameDestination(HOSTED, { ...HOSTED, address: " https://ai.example.test/v1 " })).toBe(true);
    expect(keyStep(HOSTED, ` ${KEY} `, HOSTED)).toEqual({ do: "send", value: KEY, for: HOSTED });
    expect(keyStep(HOSTED, "  ", HOSTED)).toEqual({ do: "nothing" });
  });

  it("refused, then Enter again: the key typed for one address is cleared, never sent to the address now shown", () => {
    // Enter: sent for A and refused, because another session saved B. The screen is read again and shows B.
    expect(keyStep(HOSTED, KEY, HOSTED)).toMatchObject({ do: "send", for: HOSTED });
    // Enter again, a blur, or any button that hands over what is typed.
    expect(keyStep(HOSTED, KEY, OTHER)).toEqual({ do: "clear", note: ADDRESS_NOTE });
    // Once cleared there is nothing left to send.
    expect(keyStep(undefined, "", OTHER)).toEqual({ do: "nothing" });
  });

  it("is cleared when the service changes, and when nobody knows what it was typed for", () => {
    expect(keyStep(HOSTED, KEY, { provider: "mistral", address: "" }))
      .toEqual({ do: "clear", note: "The service changed, so the key you typed was cleared." });
    expect(keyStep(undefined, KEY, HOSTED)).toMatchObject({ do: "clear" });
  });
});

describe("a key that is typed and not saved", () => {
  it("stops a test, a sample and the model list, which never save it", async () => {
    const queue = createSaveQueue();
    let text = KEY;
    queue.register(unsavedKeyField(() => text));
    expect(await settledFor(queue, HOSTED, () => HOSTED)).toBe("Save the API key first.");
    expect(await queue.quiet()).toBe("Save the API key first.");
    text = "  ";
    expect(await settledFor(queue, HOSTED, () => HOSTED)).toBeUndefined();
  });

  it("does not stop its own save, and an address typed just before a click is still saved first", async () => {
    const queue = createSaveQueue();
    queue.register(unsavedKeyField(() => KEY));
    const done: string[] = [];
    queue.register(field({ flush: () => { void queue.track(later(5, undefined, done, "address")); } }));
    const sent: unknown[] = [];
    await saveKeyFor(queue, HOSTED, () => HOSTED, async (change) => { sent.push(change); }, KEY);
    expect(done).toEqual(["address"]);
    expect(sent).toHaveLength(1);
  });
});

describe("“Save the API key first.”", () => {
  it("is no longer true once no key is typed, and nothing else said goes away with it", () => {
    const said = "Save the API key first. The test was not run, so that it does not test other settings than the ones you see.";
    expect(noLongerTrue(said, true)).toBe(false);
    expect(noLongerTrue(said, false)).toBe(true);
    expect(noLongerTrue("A change could not be saved. Try again. The test was not run.", false)).toBe(false);
    expect(noLongerTrue("", false)).toBe(false);
  });
});

describe("a test, a sample or the model list", () => {
  const LOCAL = { provider: "local" as const, address: "http://localhost:11434" };

  it("runs when the server has what was on screen at the click", async () => {
    expect(await settledFor(createSaveQueue(), LOCAL, () => LOCAL)).toBeUndefined();
  });

  it("stops when a save failed meanwhile", async () => {
    const queue = createSaveQueue();
    queue.track(failing(3, "That address cannot be used.")).catch(() => undefined);
    expect(await settledFor(queue, LOCAL, () => LOCAL)).toBe("A change could not be saved. That address cannot be used.");
  });

  it("stops when the provider or address is no longer the one that was clicked for", async () => {
    const queue = createSaveQueue();
    let saved: Destination = LOCAL;
    void queue.track(later(3, undefined).then(() => { saved = { provider: "lm-studio", address: "" }; }));
    expect(await settledFor(queue, LOCAL, () => saved)).toBe("The service or address on this screen changed while this was waiting.");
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

describe("what the server has, right after a save", () => {
  it("is the save's own answer before the screen has caught up, then the screen again", () => {
    const latest = createLatest("old");
    expect(latest.get()).toBe("old");
    latest.answered("new", latest.started());
    expect(latest.get()).toBe("new");
    latest.shown("new");
    expect(latest.get()).toBe("new");
    latest.shown("newer");
    expect(latest.get()).toBe("newer");
  });

  it("ignores the answer to a save that began before one already answered, and forgets any answer at the next redraw", () => {
    const latest = createLatest("A");
    const keyForA = latest.started();
    const addressB = latest.started();
    latest.answered("B", addressB);
    // The slow answer to the older save arrives last, and something waiting for it reads on before the redraw.
    latest.answered("A", keyForA);
    expect(latest.get()).toBe("B");
    latest.shown("B");
    expect(latest.get()).toBe("B");

    latest.answered("C", latest.started());
    latest.shown("B");
    expect(latest.get()).toBe("B");
  });
});
