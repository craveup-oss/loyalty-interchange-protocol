import type { SectionStatus, SettingsEntry, SettingsView } from "./types.js";

export type OverviewEntry = Pick<SettingsEntry, "id" | "label" | "group" | "status">;

export interface OverviewSection {
  id: string;
  label: string;
  group: string;
  status: SectionStatus;
}

export interface SettingsOverview {
  groups: Array<{ label: string; sections: OverviewSection[] }>;
  problems: Array<{ id: string; label: string; message: string; fix: string }>;
  lead: string;
}

/** What the cards, the section list and the problems banner all show. */
export function settingsOverview(entries: OverviewEntry[], settings: SettingsView): SettingsOverview {
  const sections = entries.flatMap(({ id, label, group, status }): OverviewSection[] => {
    const section = settings.sections[id];
    return section ? [{ id, label, group, status: status?.(section) ?? section.status }] : [];
  });
  const labels = [...new Set(sections.map(({ group }) => group))];
  const problems = sections.flatMap(({ id, label, status }) =>
    status.problem ? [{ id, label, ...status.problem }] : []
  );
  return {
    groups: labels.map((label) => ({ label, sections: sections.filter(({ group }) => group === label) })),
    problems,
    lead: problems.length === 0
      ? "Nothing here needs your attention."
      : problems.length === 1
        ? "1 thing needs your attention."
        : `${problems.length} things need your attention.`
  };
}
