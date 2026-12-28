import { describe, expect, it } from "vitest";
import { keyIsHeld } from "./ai.js";
import { heldText } from "../page-save.js";
import { createKeyEntry, emptyKeyEntry, keyInputProps, keyInputShown, wireKeyEntry, type KeyEntryState } from "./key-entry.js";
import { createSaveQueue, unsavedKeyField, type Destination, type Destinations } from "./saves.js";

const A: Destination = { provider: "openai-compatible", address: "https://a.example.test/v1" };
const B: Destination = { provider: "openai-compatible", address: "https://b.example.test/v1" };
const KEY = ["example", "key", "0001"].join("-");
const ADDRESS_NOTE = "The server address changed, so the key you typed was cleared. Enter the key for this address.";

function harness() {
  const world = {
    screen: A,
    sent: [] as Array<{ value: string | null; for: Destination }>,
    /** How the next save ends. Left unset, it succeeds at once. */
    answer: undefined as (() => Promise<unknown>) | undefined,
    state: undefined as KeyEntryState | undefined,
    notes: [] as string[],
    /** What the page was told about its "Not everything is saved" label. */
    label: [] as string[]
  };
  const say = heldText((step) => { world.label.push(step); });
  const entry = createKeyEntry({
    onScreen: () => world.screen,
    save: (value, enteredFor) => {
      world.sent.push({ value, for: enteredFor });
      return world.answer ? world.answer() : Promise.resolve();
    },
    show: (state) => { world.state = state; },
    note: (text) => { world.notes.push(text); },
    held: say
  });
  return { world, entry };
}

describe("the API key field", () => {
  it("saves only when asked to, for the service and address on screen when typing began", async () => {
    const { world, entry } = harness();
    entry.type(KEY);
    expect(world.sent).toEqual([]);
    await entry.submit();
    expect(world.sent).toEqual([{ value: KEY, for: A }]);
    expect(world.state).toMatchObject({ text: "", replacing: false, saving: false, failure: "", saved: true });
  });

  it("is cleared, with the reason, the moment the address on screen is another one", () => {
    const { world, entry } = harness();
    entry.type(KEY);
    world.screen = B;
    entry.screenChanged();
    expect(world.state).toMatchObject({ text: "", failure: "" });
    expect(world.notes.at(-1)).toBe(ADDRESS_NOTE);
    expect(world.sent).toEqual([]);
  });

  it("refused, then Enter again: what was typed for one address never goes to the one now shown", async () => {
    const { world, entry } = harness();
    entry.type(KEY);
    world.answer = async () => {
      // Another session saved B: the server refuses, and the page is read again.
      world.screen = B;
      entry.screenChanged();
      throw new Error("The API key was not saved, because the service or address on this screen is no longer the one that is saved.");
    };
    await entry.submit();
    await entry.submit();
    expect(world.sent).toHaveLength(1);
    expect(world.state).toMatchObject({ text: "", failure: "" });
    expect(world.notes.at(-1)).toBe(ADDRESS_NOTE);
  });

  it("is not sent by Enter for another address even when nobody said the screen changed", async () => {
    const { world, entry } = harness();
    entry.type(KEY);
    world.screen = B;
    await entry.submit();
    expect(world.sent).toEqual([]);
    expect(world.state?.text).toBe("");
    expect(world.notes.at(-1)).toBe(ADDRESS_NOTE);
  });

  it("drops an old failure when the key is typed again, emptied or cleared", async () => {
    const refused = () => Promise.reject(new Error("The server address on this screen is not saved. Correct it first. The key was not saved and is still in the field."));
    const failing = async () => {
      const made = harness();
      made.world.answer = refused;
      made.entry.type(KEY);
      await made.entry.submit();
      expect(made.world.state).toMatchObject({ text: KEY, failure: expect.stringContaining("still in the field") });
      return made;
    };
    const retyped = await failing();
    retyped.entry.type(`${KEY}x`);
    expect(retyped.world.state?.failure).toBe("");
    const emptied = await failing();
    emptied.entry.type("");
    expect(emptied.world.state?.failure).toBe("");
    const cleared = await failing();
    cleared.world.screen = B;
    cleared.entry.screenChanged();
    expect(cleared.world.state).toMatchObject({ text: "", failure: "" });
  });

  it("cannot change while its save runs, and is not sent twice", async () => {
    const { world, entry } = harness();
    let arrive!: () => void;
    world.answer = () => new Promise<void>((resolve) => { arrive = resolve; });
    entry.type(KEY);
    const saving = entry.submit();
    expect(world.state?.saving).toBe(true);
    entry.type("another-key-typed-meanwhile");
    await entry.submit();
    expect(world.state?.text).toBe(KEY);
    arrive();
    await saving;
    expect(world.sent).toEqual([{ value: KEY, for: A }]);
    expect(world.state).toMatchObject({ text: "", saving: false, saved: true });
  });

  it("does not say a key is still in the field when it was cleared while its save waited", async () => {
    const { world, entry } = harness();
    let refuse!: (cause: Error) => void;
    world.answer = () => new Promise((_resolve, reject) => { refuse = reject; });
    entry.type(KEY);
    const saving = entry.submit();
    world.screen = B;
    entry.screenChanged();
    refuse(new Error("The key was not saved and is still in the field."));
    await saving;
    expect(world.state).toMatchObject({ text: "", saving: false, failure: "", saved: false });
    expect(world.notes.at(-1)).toBe(ADDRESS_NOTE);
  });

  it("goes back to the saved key on Cancel, and removes it only when asked", async () => {
    const { world, entry } = harness();
    entry.replace();
    entry.type(KEY);
    entry.cancel();
    expect(world.state).toMatchObject({ text: "", replacing: false });
    expect(world.sent).toEqual([]);
    await entry.remove();
    expect(world.sent).toEqual([{ value: null, for: A }]);
  });

  it("says the service changed when the field is taken away with a key still typed", () => {
    const typed = harness();
    typed.entry.type(KEY);
    typed.entry.gone();
    expect(typed.world.notes.at(-1)).toBe("The service changed, so the key you typed was cleared.");
    const empty = harness();
    empty.entry.gone();
    expect(empty.world.notes).toEqual([]);
  });

  it("forgets the reason an earlier key was cleared once a new one is typed", () => {
    const { world, entry } = harness();
    entry.type(KEY);
    world.screen = B;
    entry.screenChanged();
    entry.type("k");
    expect(world.notes.at(-1)).toBe("");
  });

  it("stays on screen, counts as unsaved and can be saved or cancelled while there is text, whatever key is saved underneath", async () => {
    const { world, entry } = harness();
    const guard = unsavedKeyField(entry.text);
    entry.type(KEY);
    // Another session saved a key for this address meanwhile: the saved state changed under the text.
    for (const mode of ["enter", "saved", "look", "none"] as const) {
      expect(keyInputShown(mode, world.state!), mode).toBe(true);
    }
    expect(keyIsHeld(world.state!.text)).toBe(true);
    expect(guard.blocked()).toBe("Save the API key first.");

    entry.cancel();
    expect(keyInputShown("saved", world.state!)).toBe(false);
    expect(keyInputShown("enter", world.state!)).toBe(true);
    expect(keyIsHeld(world.state!.text)).toBe(false);
    expect(guard.blocked()).toBeUndefined();

    entry.type(KEY);
    await entry.submit();
    expect(world.sent).toEqual([{ value: KEY, for: A }]);
    expect(keyInputShown("saved", world.state!)).toBe(false);
    expect(guard.blocked()).toBeUndefined();
  });

  it("says the answer did not arrive, never that saving failed, when nobody knows whether the key was saved", async () => {
    const { world, entry } = harness();
    world.answer = () => Promise.reject(new TypeError("Failed to fetch"));
    entry.type(KEY);
    await entry.submit();
    expect(world.state).toMatchObject({ text: KEY, saving: false, failure: "", unsure: "saved", saved: false });
    world.answer = undefined;
    await entry.submit();
    expect(world.sent).toHaveLength(2);
    expect(world.state).toMatchObject({ text: "", unsure: "", saved: true });

    world.answer = () => Promise.reject(new TypeError("Failed to fetch"));
    entry.type(KEY);
    await entry.submit();
    entry.cancel();
    expect(world.state).toMatchObject({ text: "", unsure: "" });

    await entry.remove();
    expect(world.state).toMatchObject({ failure: "", unsure: "removed", saved: false });
    world.answer = undefined;
    await entry.remove();
    expect(world.state).toMatchObject({ unsure: "", saved: true });
  });

  it("tells the page while it holds unsaved text, and lets go when that ends, however it ends", async () => {
    const { world, entry } = harness();
    entry.type("k");
    entry.type(KEY);
    expect(world.label).toEqual(["held"]);
    entry.cancel();
    expect(world.label).toEqual(["held", "released"]);
    entry.type(KEY);
    await entry.submit();
    expect(world.label).toEqual(["held", "released", "held", "released"]);
    entry.type(KEY);
    world.screen = B;
    entry.screenChanged();
    entry.type(KEY);
    entry.gone();
    expect(world.label).toEqual(["held", "released", "held", "released", "held", "released", "held", "released"]);
  });

  it("taken away while its save runs: lets go of the label for good, whether that save then fails or works", async () => {
    for (const ending of ["fails", "works"] as const) {
      const { world, entry } = harness();
      let end: { resolve(): void; reject(cause: unknown): void } | undefined;
      world.answer = () => new Promise<void>((resolve, reject) => { end = { resolve, reject }; });
      entry.type(KEY);
      const saving = entry.submit();
      entry.gone();
      expect(world.notes.at(-1), ending).toBe("The service changed, so the key you typed was cleared.");
      expect(world.label, ending).toEqual(["held", "released"]);
      if (ending === "fails") end!.reject(new Error("Something went wrong on the server."));
      else end!.resolve();
      await saving;
      expect(world.label, ending).toEqual(["held", "released"]);
      expect(entry.text(), ending).toBe("");
      expect(world.state, ending).toMatchObject({ text: "", failure: "", unsure: "" });
      await entry.submit();
      expect(world.sent, ending).toHaveLength(1);
    }
  });

  it("drops an old failure, and “may already be removed”, when the owner starts replacing the key", async () => {
    const { world, entry } = harness();
    world.answer = () => Promise.reject(new TypeError("Failed to fetch"));
    await entry.remove();
    expect(world.state).toMatchObject({ unsure: "removed" });
    entry.replace();
    expect(world.state).toMatchObject({ replacing: true, failure: "", unsure: "" });

    world.answer = () => Promise.reject(new Error("Something went wrong on the server."));
    await entry.remove();
    expect(world.state!.failure).not.toBe("");
    entry.replace();
    expect(world.state).toMatchObject({ replacing: true, failure: "", unsure: "" });
  });

  it("on the page: follows the screen, holds back the list and the test, and leaves nothing behind", async () => {
    const { world, entry } = harness();
    const queue = createSaveQueue();
    const listeners = new Set<() => void>();
    const destinations: Destinations = {
      onScreen: () => world.screen,
      saved: () => world.screen,
      subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      }
    };
    const leave = wireKeyEntry(entry, queue, destinations);
    entry.type(KEY);
    expect(await queue.settle()).toBe("Save the API key first.");

    world.screen = B;
    for (const listener of listeners) listener();
    expect(world.state).toMatchObject({ text: "" });
    expect(world.notes.at(-1)).toBe(ADDRESS_NOTE);
    expect(await queue.settle()).toBeUndefined();

    entry.type(KEY);
    leave();
    expect(listeners.size).toBe(0);
    expect(await queue.settle()).toBeUndefined();
    expect(world.label.at(-1)).toBe("released");
    expect(world.notes.at(-1)).toBe("The service changed, so the key you typed was cleared.");
  });

  it("gives its input a way to type and nothing that saves on leaving, and locks it while its save runs", () => {
    const { entry, world } = harness();
    const props = keyInputProps(entry, { ...emptyKeyEntry, text: KEY });
    expect(Object.keys(props).sort()).toEqual(["onChange", "readOnly", "value"]);
    expect(props).toMatchObject({ readOnly: false, value: KEY });
    props.onChange({ target: { value: "k" } });
    expect(world.state).toMatchObject({ text: "k" });
    expect(world.sent).toEqual([]);
    expect(keyInputProps(entry, { ...emptyKeyEntry, text: KEY, saving: true }).readOnly).toBe(true);
  });
});
