import { describe, expect, it } from "vitest";
import { heldText, initialPageSave, pageSaveLabel, pageSaveReducer, type PageSave, type PageSaveStep } from "./page-save.js";

const after = (...steps: PageSaveStep[]): PageSave =>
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

  it("says saving from the first key typed in a field until that text is saved", () => {
    expect(pageSaveLabel(after("typing"))).toBe("Saving…");
    expect(pageSaveLabel(after("typing", "started", "typed"))).toBe("Saving…");
    expect(pageSaveLabel(after("typing", "started", "typed", "saved"))).toBe("All changes saved");
    expect(pageSaveLabel(after("typing", "started", "typed", "failed"))).toBe("Could not save");
  });

  it("goes back to saved when what was typed turned out to be no change", () => {
    expect(pageSaveLabel(after("typing", "typed"))).toBe("All changes saved");
  });

  it("says not everything is saved while a field holds back text it will not send", () => {
    expect(pageSaveLabel(after("held"))).toBe("Not everything is saved");
    expect(pageSaveLabel(after("started", "saved", "held"))).toBe("Not everything is saved");
    expect(pageSaveLabel(after("held", "released"))).toBe("All changes saved");
  });

  it("keeps saying so until every field that holds text has let go", () => {
    expect(pageSaveLabel(after("held", "held", "released"))).toBe("Not everything is saved");
    expect(pageSaveLabel(after("held", "held", "released", "released"))).toBe("All changes saved");
    expect(pageSaveLabel(after("released", "held"))).toBe("Not everything is saved");
  });

  it("still says saving while a save runs, and puts a failed save first", () => {
    expect(pageSaveLabel(after("held", "started"))).toBe("Saving…");
    expect(pageSaveLabel(after("held", "typing"))).toBe("Saving…");
    expect(pageSaveLabel(after("held", "started", "saved"))).toBe("Not everything is saved");
    expect(pageSaveLabel(after("held", "started", "failed"))).toBe("Could not save");
    expect(pageSaveLabel(after("started", "failed", "held", "released"))).toBe("Could not save");
  });
});

describe("one field holding text back", () => {
  const page = () => {
    let state = initialPageSave;
    return { report: (type: PageSaveStep) => { state = pageSaveReducer(state, { type }); }, label: () => pageSaveLabel(state), state: () => state };
  };

  it("counts once however often it says the same thing", () => {
    const { report, label, state } = page();
    const address = heldText(report);

    address(true);
    address(true);
    expect(state().held).toBe(1);
    address(false);
    address(false);

    expect(state().held).toBe(0);
    expect(label()).toBe("All changes saved");
  });

  it("does not release what another field still holds", () => {
    const { report, label } = page();
    const [address, model] = [heldText(report), heldText(report)];
    address(true);
    model(true);

    address(false);
    address(false);
    expect(label()).toBe("Not everything is saved");

    model(false);
    expect(label()).toBe("All changes saved");
  });
});
