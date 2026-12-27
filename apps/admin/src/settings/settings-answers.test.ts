import { describe, expect, it } from "vitest";
import { applySectionAnswer, heldSettings } from "./settings-answers.js";
import type { SectionView, SettingsView } from "./types.js";

const section = (values: Record<string, unknown>): SectionView =>
  ({ values, secrets: {}, status: { tone: "on", main: "On" } });

const loaded: SettingsView = {
  revision: 1,
  can_edit: true,
  secret_storage: { available: true, source: "key_file" },
  sections: { about: section({ check_daily: true }), email: section({ from: "" }) }
};

describe("answers to saves on the Settings page", () => {
  it("shows a section as its newest answer has it", () => {
    const held = applySectionAnswer(heldSettings(loaded), "about", { revision: 2, section: section({ check_daily: false }) });

    expect(held.view.revision).toBe(2);
    expect(held.view.sections["about"]!.values).toEqual({ check_daily: false });
    expect(held.view.sections["email"]).toBe(loaded.sections["email"]);
    expect(held.view.can_edit).toBe(true);
  });

  it("ignores an older save's answer that arrives after a newer one", () => {
    const off = { revision: 2, section: section({ check_daily: false }) };
    const on = { revision: 3, section: section({ check_daily: true }) };

    const newestFirst = applySectionAnswer(applySectionAnswer(heldSettings(loaded), "about", on), "about", off);
    const inOrder = applySectionAnswer(applySectionAnswer(heldSettings(loaded), "about", off), "about", on);

    expect(newestFirst).toEqual(inOrder);
    expect(newestFirst.view.sections["about"]!.values).toEqual({ check_daily: true });
    expect(newestFirst.view.revision).toBe(3);
  });

  it("ignores an answer older than the page was loaded at", () => {
    const held = heldSettings({ ...loaded, revision: 5 });

    expect(applySectionAnswer(held, "about", { revision: 4, section: section({ check_daily: false }) })).toBe(held);
  });

  it("keeps a section's own newest answer when another section was saved later", () => {
    const start = heldSettings(loaded);
    const email = { revision: 3, section: section({ from: "hello@example.test" }) };
    const about = { revision: 2, section: section({ check_daily: false }) };

    const held = applySectionAnswer(applySectionAnswer(start, "email", email), "about", about);

    expect(held.view.sections["about"]!.values).toEqual({ check_daily: false });
    expect(held.view.sections["email"]!.values).toEqual({ from: "hello@example.test" });
    expect(held.view.revision).toBe(3);
  });

  it("takes an answer at the revision already shown, such as an action that saved nothing", () => {
    const held = applySectionAnswer(heldSettings(loaded), "about", { revision: 1, section: section({ check_daily: true, seen: 1 }) });

    expect(held.view.sections["about"]!.values).toEqual({ check_daily: true, seen: 1 });
  });
});
