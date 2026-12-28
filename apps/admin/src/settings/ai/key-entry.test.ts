import { describe, expect, it } from "vitest";
import { createKeyEntry, type KeyEntryState } from "./key-entry.js";
import type { Destination } from "./saves.js";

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
    notes: [] as string[]
  };
  const entry = createKeyEntry({
    onScreen: () => world.screen,
    save: (value, enteredFor) => {
      world.sent.push({ value, for: enteredFor });
      return world.answer ? world.answer() : Promise.resolve();
    },
    show: (state) => { world.state = state; },
    note: (text) => { world.notes.push(text); }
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
});
