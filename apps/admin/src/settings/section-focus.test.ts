import { describe, expect, it } from "vitest";
import { SECTION_HEADING_ID, focusAfterMove, sectionCardId } from "./section-focus.js";

describe("where focus goes when Settings changes what it shows", () => {
  it("goes to the section's heading when a section opens", () => {
    expect(focusAfterMove(undefined, "about")).toBe(SECTION_HEADING_ID);
    expect(focusAfterMove("email", "about")).toBe(SECTION_HEADING_ID);
  });

  it("goes back to the card of the section that was left", () => {
    expect(focusAfterMove("about", undefined)).toBe(sectionCardId("about"));
    expect(sectionCardId("about")).toBe("settings-card-about");
  });

  it("stays where it is when nothing changed", () => {
    expect(focusAfterMove("about", "about")).toBeUndefined();
    expect(focusAfterMove(undefined, undefined)).toBeUndefined();
  });
});
