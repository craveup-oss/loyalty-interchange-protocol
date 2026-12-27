import { describe, expect, it } from "vitest";
import { initialSecretField, secretFieldMode, secretFieldReducer, secretToSave } from "./secret-field.js";
import { secretSummary } from "./secret-state.js";
import type { SecretStorage } from "./types.js";

const storage: SecretStorage = { available: true, source: "key_file" };
const saved = secretSummary({ set: true, last4: "9876" }, storage);
const empty = secretSummary({ set: false }, storage);

describe("what a secret field offers", () => {
  it("asks for a value that is not saved, or cannot be read any more", () => {
    expect(secretFieldMode(empty, true, false)).toBe("enter");
    expect(secretFieldMode(secretSummary({ set: false, unreadable: true }, storage), true, false)).toBe("enter");
  });

  it("offers Replace and Remove for a saved value, and the entry again while replacing", () => {
    expect(secretFieldMode(saved, true, false)).toBe("saved");
    expect(secretFieldMode(saved, true, true)).toBe("enter");
  });

  it("offers nothing to someone who may only look", () => {
    expect(secretFieldMode(saved, false, false)).toBe("look");
    expect(secretFieldMode(saved, false, true)).toBe("look");
    expect(secretFieldMode(empty, false, false)).toBe("look");
  });

  it("offers nothing while this server cannot save secrets", () => {
    const summary = secretSummary({ set: false }, { available: false, source: "missing", message: "Set LIP_SECRET_KEY." });

    expect(secretFieldMode(summary, true, false)).toBe("look");
  });
});

describe("entering, replacing and removing a secret", () => {
  it("sends the typed value without the spaces around it, and nothing when empty", () => {
    expect(secretToSave("  example-connection-password-9876 ")).toBe("example-connection-password-9876");
    expect(secretToSave("   ")).toBeUndefined();
  });

  it("forgets the typed value once it is saved", () => {
    const typed = secretFieldReducer(initialSecretField, { type: "typed", text: "example-connection-password-9876" });
    const saving = secretFieldReducer(typed, { type: "saving" });
    const done = secretFieldReducer(saving, { type: "saved" });

    expect(saving).toEqual({ text: "example-connection-password-9876", replacing: false, saving: { phase: "saving" } });
    expect(done).toEqual({ text: "", replacing: false, saving: { phase: "saved" } });
  });

  it("opens the entry to replace a saved value and closes it again on Cancel or success", () => {
    const replacing = secretFieldReducer(initialSecretField, { type: "replace" });
    const typed = secretFieldReducer(replacing, { type: "typed", text: "next" });

    expect(replacing.replacing).toBe(true);
    expect(secretFieldReducer(typed, { type: "cancel" })).toEqual(initialSecretField);
    expect(secretFieldReducer(secretFieldReducer(typed, { type: "saving" }), { type: "saved" }))
      .toEqual({ text: "", replacing: false, saving: { phase: "saved" } });
  });

  it("keeps what was typed and says why when saving or removing fails", () => {
    const typed = secretFieldReducer(secretFieldReducer(initialSecretField, { type: "replace" }), { type: "typed", text: "next" });
    const failed = secretFieldReducer(secretFieldReducer(typed, { type: "saving" }), { type: "failed", message: "Try again." });

    expect(failed).toEqual({ text: "next", replacing: true, saving: { phase: "failed", message: "Try again." } });
  });
});
