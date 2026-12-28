import { describe, expect, it } from "vitest";
import { createModelList, modelListHelper, shownList, type Listed } from "./model-list.js";

const MODELS = [{ id: "gemma4", name: "gemma4" }];
const CHANGED = "The service, address or key changed while the list was being fetched. Get the list again.";

function harness(start = "A") {
  const world = {
    saved: start,
    why: undefined as string | undefined,
    fetched: 0,
    /** Runs while the click's own saves are waited for. */
    whileSettling: undefined as (() => void) | undefined,
    answer: (): Promise<{ models: typeof MODELS; list_for: string }> => Promise.resolve({ models: MODELS, list_for: world.saved }),
    state: { phase: "idle" } as Listed,
    flushed: [] as boolean[]
  };
  const list = createModelList({
    settle: async (clicked) => {
      world.flushed.push(clicked);
      await Promise.resolve();
      world.whileSettling?.();
      return world.why;
    },
    fetch: () => {
      world.fetched += 1;
      return world.answer();
    },
    show: (state) => { world.state = state; }
  });
  return { world, list, shown: () => shownList(world.state, world.saved, true) };
}

describe("the list of models", () => {
  it("ends the first click in a list when the click's own save changed the address or key", async () => {
    const { world, list, shown } = harness();
    world.whileSettling = () => {
      world.saved = "B";
      list.changed("B", false);
    };
    await list.ask(true);
    expect(world.flushed).toEqual([true]);
    expect(world.fetched).toBe(1);
    expect(shown()).toEqual({ phase: "loaded", models: MODELS });
  });

  it("keeps a list that arrived just before the screen caught up with the save", async () => {
    const { world, list, shown } = harness();
    world.answer = async () => ({ models: MODELS, list_for: "B" });
    await list.ask(true);
    world.saved = "B";
    list.changed("B", false);
    expect(shown()).toEqual({ phase: "loaded", models: MODELS });
  });

  it("asks nothing while the screen shows something that is not saved, and says why", async () => {
    const { world, list, shown } = harness();
    world.why = "The server address on this screen is not saved. Correct it first.";
    await list.ask(true);
    expect(world.fetched).toBe(0);
    expect(shown()).toEqual({ phase: "failed", message: "The server address on this screen is not saved. Correct it first. The list was not fetched." });
  });

  it("never shows a list for an older service, address or key, and says so after a click", async () => {
    const { world, list, shown } = harness();
    let arrive!: () => void;
    world.answer = () => new Promise((resolve) => { arrive = () => resolve({ models: MODELS, list_for: "A" }); });
    const asking = list.ask(true);
    await Promise.resolve();
    await Promise.resolve();
    world.saved = "B";
    list.changed("B", false);
    arrive();
    await asking;
    expect(shown()).toEqual({ phase: "failed", message: CHANGED });
  });

  it("drops a list nobody is waiting for when the service, address or key changes", async () => {
    const { world, list, shown } = harness();
    await list.ask(true);
    world.saved = "B";
    list.changed("B", false);
    expect(shown()).toEqual({ phase: "idle" });
    expect(world.fetched).toBe(1);
  });

  it("fetches again by itself only while AI is on, and without handing over what is typed", async () => {
    const { world, list, shown } = harness();
    world.saved = "B";
    list.changed("B", true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(world.flushed).toEqual([false]);
    expect(shown()).toEqual({ phase: "loaded", models: MODELS });
  });

  it("throws away the answer to a request that a later change replaced", async () => {
    const { world, list, shown } = harness();
    const arrivals: Array<() => void> = [];
    world.answer = () => new Promise((resolve) => { const listFor = world.saved; arrivals.push(() => resolve({ models: [{ id: listFor, name: listFor }], list_for: listFor })); });
    list.changed("A", true);
    await Promise.resolve();
    await Promise.resolve();
    world.saved = "B";
    list.changed("B", true);
    await Promise.resolve();
    await Promise.resolve();
    arrivals[1]!();
    arrivals[0]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(shown()).toEqual({ phase: "loaded", models: [{ id: "B", name: "B" }] });
  });

  it("says in our words why a list could not be fetched", async () => {
    const { world, list, shown } = harness();
    world.answer = () => Promise.reject(new Error("Could not list the models. The AI service did not answer."));
    await list.ask(true);
    expect(shown()).toEqual({ phase: "failed", message: "Could not list the models. The AI service did not answer." });
  });
});

describe("the line under the model", () => {
  it("only mentions getting a list to someone who has the button", () => {
    expect(modelListHelper("idle", true)).toBe("OpenRegulars picks no model for you. Get the list from your service, or type a name.");
    expect(modelListHelper("idle", false)).toBe("OpenRegulars picks no model for you.");
    expect(modelListHelper("loaded", true)).toBe("OpenRegulars picks no model for you. The list is what your service offers right now.");
    expect(modelListHelper("failed", true)).toBe("OpenRegulars picks no model for you.");
  });

  it("stops saying “Save the API key first.” once no key is typed", () => {
    const blocked: Listed = { phase: "failed", message: "Save the API key first. The list was not fetched." };
    expect(shownList(blocked, "one", true)).toEqual(blocked);
    expect(shownList(blocked, "one", false)).toEqual({ phase: "idle" });
    const other: Listed = { phase: "failed", message: "Could not list the models. Try again." };
    expect(shownList(other, "one", false)).toEqual(other);
  });
});
