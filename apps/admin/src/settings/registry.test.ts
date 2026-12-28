import { describe, expect, it } from "vitest";
import { aiSettingsEntry } from "./ai/entry.js";
import { googleSettingsEntry } from "./google/entry.js";
import { settingsOverview } from "./overview.js";
import { settingsRegistry } from "./registry.js";
import type { SectionView, SettingsView } from "./types.js";

const section: SectionView = { values: {}, secrets: {}, status: { tone: "off", main: "Off" } };
const settings = (ids: string[]): SettingsView => ({
  revision: 1,
  can_edit: true,
  secret_storage: { available: true, source: "key_file" },
  sections: Object.fromEntries(ids.map((id) => [id, section]))
});

describe("the sections Settings knows", () => {
  it("lists only sections that have been built, each once", () => {
    const ids = settingsRegistry.map(({ id }) => id);

    expect(ids).toEqual([aiSettingsEntry, googleSettingsEntry].flatMap((entry) => entry ? [entry.id] : []).concat("about"));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("shows a section only when the server has it too", () => {
    const shown = (ids: string[]): string[] =>
      settingsOverview(settingsRegistry, settings(ids)).groups.flatMap((group) => group.sections.map(({ id }) => id));

    expect(shown(["about"])).toEqual(["about"]);
    expect(shown(["about", "not-built-yet"])).toEqual(["about"]);
    expect(shown([])).toEqual([]);
  });
});
