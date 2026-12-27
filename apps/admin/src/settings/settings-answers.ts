import type { SectionView, SettingsView } from "./types.js";

/** Settings as the page shows them, with the revision each section was last read at. */
export interface HeldSettings {
  view: SettingsView;
  applied: Record<string, number>;
}

export interface SectionAnswer {
  /** The revision of all settings that `section` was read at. */
  revision: number;
  section: SectionView;
}

export function heldSettings(view: SettingsView): HeldSettings {
  return {
    view,
    applied: Object.fromEntries(Object.keys(view.sections).map((id) => [id, view.revision]))
  };
}

/**
 * Answers can arrive in another order than the saves were made. A section
 * only ever moves forward: an answer read before the one already shown is
 * dropped. Revisions count saves to every section, so each section keeps its
 * own.
 */
export function applySectionAnswer(held: HeldSettings, id: string, answer: SectionAnswer): HeldSettings {
  if (answer.revision < (held.applied[id] ?? 0)) return held;
  return {
    view: {
      ...held.view,
      revision: Math.max(held.view.revision, answer.revision),
      sections: { ...held.view.sections, [id]: answer.section }
    },
    applied: { ...held.applied, [id]: answer.revision }
  };
}
