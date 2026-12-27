import { describe, expect, it } from "vitest";
import { settingsOverview, type OverviewEntry } from "./overview.js";
import type { SectionStatus, SettingsView } from "./types.js";

const entries: OverviewEntry[] = [
  { id: "email", label: "Email", group: "Connections" },
  { id: "about", label: "About", group: "This install" },
  { id: "orders", label: "Ordering system", group: "Connections" }
];

function settings(statuses: Record<string, SectionStatus>): SettingsView {
  return {
    revision: 1,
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
  it("groups sections in the order the registry lists them", () => {
    const overview = settingsOverview(entries, settings({ about: working, email: working, orders: off }));

    expect(overview.groups.map(({ label, sections }) => [label, sections.map(({ id }) => id)])).toEqual([
      ["Connections", ["email", "orders"]],
      ["This install", ["about"]]
    ]);
    expect(overview.groups[0]!.sections[0]).toEqual({ id: "email", label: "Email", group: "Connections", status: working });
  });

  it("shows only sections the server really has", () => {
    const overview = settingsOverview(entries, settings({ about: working, unknown: working }));

    expect(overview.groups).toEqual([
      { label: "This install", sections: [{ id: "about", label: "About", group: "This install", status: working }] }
    ]);
  });

  it("lists each problem once with its fix", () => {
    const problem = { message: "OpenRegulars can no longer read the saved API key.", fix: "Enter the API key again." };
    const overview = settingsOverview(entries, settings({
      email: { tone: "attention", main: "The API key needs to be entered again", problem },
      about: { tone: "attention", main: "OpenRegulars 0.3.2", quiet: "Version 0.4.0 is available" },
      orders: off
    }));

    expect(overview.problems).toEqual([{ id: "email", label: "Email", ...problem }]);
    expect(overview.lead).toBe("1 thing needs your attention.");
  });

  it("counts several problems", () => {
    const problem = { message: "It stopped.", fix: "Start it." };
    const overview = settingsOverview(entries, settings({
      email: { tone: "attention", main: "Stopped", problem },
      orders: { tone: "attention", main: "Stopped", problem }
    }));

    expect(overview.lead).toBe("2 things need your attention.");
  });

  it("says so when nothing needs attention", () => {
    expect(settingsOverview(entries, settings({ about: working, email: off })).lead)
      .toBe("Nothing here needs your attention.");
  });

  it("lets a section refine its own status in the browser", () => {
    const refined: SectionStatus = { tone: "on", main: "OpenRegulars 0.3.2", quiet: "Checked today" };
    const overview = settingsOverview(
      [{ id: "about", label: "About", group: "This install", status: () => refined }],
      settings({ about: working })
    );

    expect(overview.groups[0]!.sections[0]!.status).toBe(refined);
  });
});
