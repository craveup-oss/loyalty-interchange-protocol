import { describe, expect, it } from "vitest";
import { autosaveDraft, autosaveReducer, initialAutosave, type AutosaveModel } from "./autosave.js";

interface Email {
  enabled: boolean;
  from: string;
}

const saved: Email = { enabled: false, from: "hello@example.test" };
const start = initialAutosave<Email>();

function after(...actions: Parameters<typeof autosaveReducer<Email>>[1][]): AutosaveModel<Email> {
  return actions.reduce((model, action) => autosaveReducer(model, action), start);
}

describe("autosave", () => {
  it("starts on the saved values with nothing to report", () => {
    expect(autosaveDraft(saved, start)).toEqual(saved);
    expect(start.state).toEqual({ phase: "idle" });
  });

  it("shows a change at once while it is being saved", () => {
    const model = after({ type: "change", patch: { enabled: true } });

    expect(autosaveDraft(saved, model)).toEqual({ enabled: true, from: "hello@example.test" });
    expect(model.state).toEqual({ phase: "saving" });
  });

  it("says Saved and follows the server once the save lands", () => {
    const model = after(
      { type: "change", patch: { enabled: true } },
      { type: "saved", patch: { enabled: true } }
    );

    expect(model.state).toEqual({ phase: "saved" });
    expect(autosaveDraft({ ...saved, enabled: true }, model)).toEqual({ enabled: true, from: "hello@example.test" });
    expect(model.edits).toEqual({});
  });

  it("puts the control back and says why when the save fails", () => {
    const model = after(
      { type: "change", patch: { enabled: true } },
      { type: "failed", patch: { enabled: true }, message: "Enter a sending address first." }
    );

    expect(autosaveDraft(saved, model)).toEqual(saved);
    expect(model.state).toEqual({ phase: "failed", message: "Enter a sending address first." });
  });

  it("keeps a newer change to the same control when an older save finishes", () => {
    const model = after(
      { type: "change", patch: { from: "first@example.test" } },
      { type: "change", patch: { from: "second@example.test" } },
      { type: "saved", patch: { from: "first@example.test" } }
    );

    expect(autosaveDraft(saved, model).from).toBe("second@example.test");
    expect(model.state).toEqual({ phase: "saving" });
  });

  it("keeps other controls' changes when one save fails", () => {
    const model = after(
      { type: "change", patch: { enabled: true } },
      { type: "change", patch: { from: "new@example.test" } },
      { type: "failed", patch: { enabled: true }, message: "No." }
    );

    expect(autosaveDraft(saved, model)).toEqual({ enabled: false, from: "new@example.test" });
    expect(model.state).toEqual({ phase: "failed", message: "No." });
  });
});
