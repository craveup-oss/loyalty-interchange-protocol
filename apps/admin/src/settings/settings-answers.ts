import type { SectionView, SettingsView } from "./types.js";

/**
 * Settings as the page shows them. Moments are counted by the page itself, one
 * for every request sent and every answer shown, so they say which came first.
 */
export interface HeldSettings {
  view: SettingsView;
  /** The revision each section was last read at, and the moment that answer was shown. */
  applied: Record<string, { revision: number; at: number }>;
  /**
   * The moment this page saw the server count from a lower revision, as it does
   * after a backup is restored. Zero until then. What was asked before it is no
   * longer true, and everything shown should be read again.
   */
  rewoundAt: number;
}

export interface SectionAnswer {
  /** The revision of all settings that `section` was read at. */
  revision: number;
  section: SectionView;
}

/** When the request was sent and when its answer came back, as this page counts. */
export interface AnswerTiming {
  sent: number;
  arrived: number;
}

export function heldSettings(view: SettingsView, at = 0, rewoundAt = 0): HeldSettings {
  return {
    view,
    applied: Object.fromEntries(Object.keys(view.sections).map((id) => [id, { revision: view.revision, at }])),
    rewoundAt
  };
}

/** Everything read again at moment `at`, remembering whether the server went back. */
export function reloadedSettings(previous: HeldSettings | undefined, view: SettingsView, at: number): HeldSettings {
  if (!previous) return heldSettings(view, at);
  return heldSettings(view, at, view.revision < previous.view.revision ? at : previous.rewoundAt);
}

/**
 * Answers can arrive in another order than the saves were made. A section
 * only ever moves forward: an answer read before the one already shown is
 * dropped. Revisions count saves to every section, so each section keeps its
 * own.
 *
 * A restored backup makes the server count from a lower revision. An answer
 * with a lower revision is therefore only late if it was asked for before the
 * one shown arrived. Asked for afterwards, it is the newest there is.
 */
export function applySectionAnswer(held: HeldSettings, id: string, answer: SectionAnswer, timing: AnswerTiming): HeldSettings {
  if (timing.sent < held.rewoundAt) return held;
  const shown = held.applied[id] ?? { revision: 0, at: 0 };
  const sections = { ...held.view.sections, [id]: answer.section };
  if (answer.revision >= shown.revision) {
    return {
      ...held,
      view: { ...held.view, revision: Math.max(held.view.revision, answer.revision), sections },
      applied: { ...held.applied, [id]: { revision: answer.revision, at: timing.arrived } }
    };
  }
  if (timing.sent < shown.at) return held;
  const now = { revision: answer.revision, at: timing.arrived };
  return {
    view: { ...held.view, revision: answer.revision, sections },
    applied: Object.fromEntries(Object.keys(sections).map((key) => [key, now])),
    rewoundAt: timing.arrived
  };
}
