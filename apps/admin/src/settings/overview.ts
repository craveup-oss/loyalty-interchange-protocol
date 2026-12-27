import { SETTINGS_GROUPS, type SectionStatus, type SettingsEntry, type SettingsGroup, type SettingsTone, type SettingsView } from "./types.js";

export type OverviewEntry = Pick<SettingsEntry, "id" | "label" | "group" | "status" | "note">;

export interface OverviewSection {
  id: string;
  label: string;
  group: SettingsGroup;
  status: SectionStatus;
  /** The few words under the section's name in the list. */
  note: string;
}

export interface SettingsOverview {
  groups: Array<{ label: SettingsGroup; sections: OverviewSection[] }>;
  problems: Array<{ id: string; label: string; message: string; fix: string }>;
}

/** What the cards, the section list and the problems banner all show. */
export function settingsOverview(entries: OverviewEntry[], settings: SettingsView): SettingsOverview {
  const sections = entries.flatMap(({ id, label, group, status, note }): OverviewSection[] => {
    const section = settings.sections[id];
    if (!section) return [];
    const shown = status?.(section) ?? section.status;
    return [{ id, label, group, status: shown, note: note?.(section) ?? (shown.tone === "off" ? "Off" : shown.main) }];
  });
  return {
    groups: SETTINGS_GROUPS
      .map((label) => ({ label, sections: sections.filter(({ group }) => group === label) }))
      .filter((group) => group.sections.length > 0),
    problems: sections.flatMap(({ id, label, status }) => status.problem ? [{ id, label, ...status.problem }] : [])
  };
}

export function stateWord(tone: SettingsTone): "On" | "Off" | "Needs a look" {
  return tone === "on" ? "On" : tone === "off" ? "Off" : "Needs a look";
}

export function problemsHeading(count: number): string {
  return count === 1 ? "1 thing needs a look" : `${count} things need a look`;
}
