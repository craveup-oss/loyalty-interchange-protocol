import { describe, expect, it } from "vitest";
import { searchWithSection, sectionFromSearch } from "./section-url.js";

describe("settings section in the address", () => {
  it("reads the section to open", () => {
    expect(sectionFromSearch("?section=about")).toBe("about");
    expect(sectionFromSearch("?code=abc&section=ordering-system")).toBe("ordering-system");
  });

  it("opens Settings without a section for the overview", () => {
    expect(sectionFromSearch("?section=overview")).toBe("overview");
  });

  it("ignores a missing or strange value", () => {
    expect(sectionFromSearch("")).toBeUndefined();
    expect(sectionFromSearch("?section=")).toBeUndefined();
    expect(sectionFromSearch("?section=../admin")).toBeUndefined();
    expect(sectionFromSearch("?section=About")).toBeUndefined();
  });

  it("writes the section and keeps the other parameters", () => {
    expect(searchWithSection("", "about")).toBe("?section=about");
    expect(searchWithSection("?code=abc&section=email", "about")).toBe("?code=abc&section=about");
  });

  it("removes the section when leaving Settings", () => {
    expect(searchWithSection("?section=about", undefined)).toBe("");
    expect(searchWithSection("?code=abc&section=about", undefined)).toBe("?code=abc");
  });
});
