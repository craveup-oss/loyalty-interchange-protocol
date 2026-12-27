import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { delayedSave } from "./delayed-save.js";

describe("saving shortly after typing stops", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("saves once, with the last thing typed, after the pause", () => {
    const save = vi.fn();
    const field = delayedSave<string>(save, 600);

    field.set("h");
    vi.advanceTimersByTime(500);
    field.set("hello");
    vi.advanceTimersByTime(599);
    expect(save).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith("hello");
  });

  it("saves at once when the owner leaves the field", () => {
    const save = vi.fn();
    const field = delayedSave<string>(save, 600);

    field.set("hello");
    field.flush();
    expect(save).toHaveBeenCalledWith("hello");

    vi.advanceTimersByTime(2_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("has nothing to save when nothing was typed", () => {
    const save = vi.fn();
    const field = delayedSave<string>(save, 600);

    field.flush();
    vi.advanceTimersByTime(2_000);

    expect(save).not.toHaveBeenCalled();
  });

  it("can drop what was typed", () => {
    const save = vi.fn();
    const field = delayedSave<string>(save, 600);

    field.set("hello");
    field.cancel();
    field.flush();
    vi.advanceTimersByTime(2_000);

    expect(save).not.toHaveBeenCalled();
  });
});
