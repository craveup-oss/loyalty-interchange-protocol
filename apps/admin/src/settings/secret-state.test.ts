import { describe, expect, it } from "vitest";
import { secretSummary } from "./secret-state.js";

const storage = { available: true, source: "key_file" };

describe("how a saved secret is described", () => {
  it("asks for one that was never saved", () => {
    expect(secretSummary({ set: false }, storage)).toEqual({ line: "Not saved yet.", canEnter: true, saved: false });
  });

  it("shows only the last characters of a saved one", () => {
    expect(secretSummary({ set: true, last4: "9876" }, storage))
      .toEqual({ line: "Saved. Ends in 9876.", canEnter: true, saved: true });
    expect(secretSummary({ set: true }, storage)).toEqual({ line: "Saved.", canEnter: true, saved: true });
  });

  it("asks for it again when it can no longer be read", () => {
    expect(secretSummary({ set: false, unreadable: true }, storage)).toEqual({
      line: "OpenRegulars can no longer read what was saved. Enter it again.",
      canEnter: true,
      saved: false
    });
  });

  it("explains when the server cannot save secrets at all", () => {
    expect(secretSummary({ set: false }, { available: false, source: "missing", message: "Set LIP_SECRET_KEY first." }))
      .toEqual({ line: "Set LIP_SECRET_KEY first.", canEnter: false, saved: false });
    expect(secretSummary({ set: false, unreadable: true }, { available: false, source: "missing" }))
      .toEqual({ line: "Passwords and keys cannot be saved on this server yet.", canEnter: false, saved: false });
  });
});
