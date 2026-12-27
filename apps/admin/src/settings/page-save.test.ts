import { describe, expect, it } from "vitest";
import { initialPageSave, pageSaveLabel, pageSaveReducer, type PageSave } from "./page-save.js";

const after = (...steps: Array<"started" | "saved" | "failed">): PageSave =>
  steps.reduce((state, type) => pageSaveReducer(state, { type }), initialPageSave);

describe("the page's one save indicator", () => {
  it("starts by saying everything is saved", () => {
    expect(pageSaveLabel(initialPageSave)).toBe("All changes saved");
  });

  it("says saving until every change under way has finished", () => {
    expect(pageSaveLabel(after("started"))).toBe("Saving…");
    expect(pageSaveLabel(after("started", "started", "saved"))).toBe("Saving…");
    expect(pageSaveLabel(after("started", "started", "saved", "saved"))).toBe("All changes saved");
  });

  it("keeps saying a change could not be saved until the next one works", () => {
    expect(pageSaveLabel(after("started", "failed"))).toBe("Could not save");
    expect(pageSaveLabel(after("started", "failed", "started"))).toBe("Saving…");
    expect(pageSaveLabel(after("started", "failed", "started", "saved"))).toBe("All changes saved");
  });

  it("does not hide a failure behind another change that worked at the same time", () => {
    expect(pageSaveLabel(after("started", "started", "failed", "saved"))).toBe("Could not save");
  });
});
