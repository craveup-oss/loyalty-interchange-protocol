import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEXT_SAVE_AFTER_MS, textAutosave, type TextAutosaveHost } from "./text-autosave.js";

/** A field as the controller sees it: what is saved, what is shown, and what was said. */
function field(save: (text: string) => Promise<unknown> = async () => undefined) {
  const state = { saved: "old", shown: "old", error: "", steps: [] as string[] };
  const host: TextAutosaveHost = {
    saved: () => state.saved,
    save: vi.fn(async (text: string) => {
      state.steps.push(`save ${text}`);
      return save(text);
    }),
    show: (text) => { state.shown = text; },
    fail: (message) => { state.error = message; },
    report: (step) => { state.steps.push(step); }
  };
  return { host, state, typing: textAutosave(host) };
}

describe("a text field that saves by itself", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("saves once, 700 ms after typing stops", () => {
    const { host, state, typing } = field();

    typing.typed("n");
    vi.advanceTimersByTime(TEXT_SAVE_AFTER_MS - 1);
    typing.typed("new");
    vi.advanceTimersByTime(TEXT_SAVE_AFTER_MS - 1);
    expect(host.save).not.toHaveBeenCalled();
    expect(state.shown).toBe("new");

    vi.advanceTimersByTime(1);
    expect(TEXT_SAVE_AFTER_MS).toBe(700);
    expect(host.save).toHaveBeenCalledTimes(1);
    expect(host.save).toHaveBeenCalledWith("new");
  });

  it("saves at once on leaving the field, and only once", () => {
    const { host, typing } = field();

    typing.typed("new");
    typing.leave();
    typing.leave();
    vi.advanceTimersByTime(TEXT_SAVE_AFTER_MS);

    expect(host.save).toHaveBeenCalledTimes(1);
  });

  it("does not save text that is the same as what is saved", () => {
    const { host, state, typing } = field();

    typing.typed("something else");
    typing.typed("old");
    typing.leave();

    expect(host.save).not.toHaveBeenCalled();
    expect(state.steps).toEqual(["typing", "typed"]);
  });

  it("tells the page it is typing until the save has started", () => {
    const { state, typing } = field();

    typing.typed("n");
    typing.typed("new");
    vi.advanceTimersByTime(TEXT_SAVE_AFTER_MS);

    expect(state.steps).toEqual(["typing", "save new", "typed"]);
  });

  it("goes back to the saved text and says why when saving fails", async () => {
    const { state, typing } = field(async () => { throw new Error("Enter a sending address like hello@example.test."); });

    typing.typed("not an address");
    typing.leave();
    await vi.advanceTimersByTimeAsync(0);

    expect(state.shown).toBe("old");
    expect(state.error).toBe("Enter a sending address like hello@example.test.");
  });

  it("keeps what the owner is typing when an earlier save fails", async () => {
    let refuse: (reason: Error) => void = () => undefined;
    const { state, typing } = field(() => new Promise((_resolve, reject) => { refuse = reject; }));

    typing.typed("first");
    typing.leave();
    typing.typed("second");
    refuse(new Error("Try again."));
    await vi.advanceTimersByTimeAsync(0);

    expect(state.shown).toBe("second");
    expect(state.error).toBe("Try again.");
  });

  it("clears an earlier failure as soon as the owner types again", async () => {
    const { state, typing } = field(async () => { throw new Error("Try again."); });
    typing.typed("first");
    typing.leave();
    await vi.advanceTimersByTimeAsync(0);

    typing.typed("second");

    expect(state.error).toBe("");
  });

  it("shows a newer saved value unless the owner is typing", () => {
    const { state, typing } = field();

    typing.savedChanged("from the server");
    expect(state.shown).toBe("from the server");

    typing.typed("mine");
    typing.savedChanged("from the server again");
    expect(state.shown).toBe("mine");
  });
});
