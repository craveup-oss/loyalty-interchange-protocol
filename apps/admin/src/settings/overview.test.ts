import { describe, expect, it } from "vitest";
import { problemsHeading, settingsOverview, stateWord, type OverviewEntry } from "./overview.js";
import type { SectionStatus, SettingsView } from "./types.js";

const entries: OverviewEntry[] = [
  { id: "about", label: "About", group: "Your data · About" },
  { id: "google", label: "Google", group: "Connected" },
  { id: "ai", label: "AI provider", group: "Writing" },
  { id: "backups", label: "Data and backups", group: "Your data · About" }
];

function settings(statuses: Record<string, SectionStatus>): SettingsView {
  return {
    revision: 1,
    can_edit: true,
    secret_storage: { available: true, source: "key_file" },
    sections: Object.fromEntries(Object.entries(statuses).map(([id, status]) => [
      id,
      { values: {}, secrets: {}, status }
    ]))
  };
}

const working: SectionStatus = { tone: "on", main: "Sending from hello@example.test" };
const off: SectionStatus = { tone: "off", main: "Not connected" };

describe("settings overview", () => {
  it("shows the groups in their fixed order, whatever order sections were added in", () => {
    const overview = settingsOverview(entries, settings({ about: working, google: off, ai: working, backups: working }));

    expect(overview.groups.map(({ label, sections }) => [label, sections.map(({ id }) => id)])).toEqual([
      ["Writing", ["ai"]],
      ["Connected", ["google"]],
      ["Your data · About", ["about", "backups"]]
    ]);
  });

  it("leaves out sections the server does not have, and groups left empty", () => {
    const overview = settingsOverview(entries, settings({ about: working, unknown: working }));

    expect(overview.groups).toEqual([{
      label: "Your data · About",
      sections: [{ id: "about", label: "About", group: "Your data · About", status: working, note: working.main }]
    }]);
  });

  it("gives each section a short note for the list: what is set up, or Off", () => {
    const overview = settingsOverview(
      [...entries.slice(1), { id: "about", label: "About", group: "Your data · About", note: () => "v0.3.2" }],
      settings({ about: working, google: off, ai: { tone: "attention", main: "The API key is missing" } })
    );
    const notes = Object.fromEntries(overview.groups.flatMap(({ sections }) => sections.map(({ id, note }) => [id, note])));

    expect(notes).toEqual({ ai: "The API key is missing", google: "Off", about: "v0.3.2" });
  });

  it("lists each problem once with its fix, and not things that are only worth knowing", () => {
    const problem = { message: "OpenRegulars can no longer read the saved API key.", fix: "Enter the API key again." };
    const overview = settingsOverview(entries, settings({
      ai: { tone: "attention", main: "The API key needs to be entered again", problem },
      about: { tone: "on", main: "OpenRegulars 0.3.2", quiet: "Version 0.4.0 is available" },
      google: off
    }));

    expect(overview.problems).toEqual([{ id: "ai", label: "AI provider", ...problem }]);
  });

  it("lets a section refine its own status in the browser", () => {
    const refined: SectionStatus = { tone: "on", main: "OpenRegulars 0.3.2", quiet: "Checked today" };
    const overview = settingsOverview(
      [{ id: "about", label: "About", group: "Your data · About", status: () => refined }],
      settings({ about: working })
    );

    expect(overview.groups[0]!.sections[0]!.status).toBe(refined);
  });

  it("names a section's state in a word or three", () => {
    expect([stateWord("on"), stateWord("off"), stateWord("attention")]).toEqual(["On", "Off", "Needs a look"]);
  });

  it("counts the problems in the banner's heading", () => {
    expect(problemsHeading(1)).toBe("1 thing needs a look");
    expect(problemsHeading(3)).toBe("3 things need a look");
  });
});
