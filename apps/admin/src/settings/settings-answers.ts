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
   * The moment this page last saw the server count from a lower revision, as it
   * does after a backup is restored. Zero until then. The sections not read
   * since are older than the server's and should be read again.
   */
  rewoundAt: number;
}

export interface SectionAnswer {
  /** The revision of all settings that `section` was read at. */
  revision: number;
  section: SectionView;
}

/** When a request was sent and when its answer came back, as this page counts. */
export interface AnswerTiming {
  sent: number;
  arrived: number;
}

type Verdict = "newer" | "late" | "rewound";

/**
 * Answers can arrive in another order than they were asked for. A section only
 * ever moves forward: what was read before the answer already shown is late.
 * Revisions count saves to every section, so each section keeps its own.
 *
 * A restored backup makes the server count from a lower revision. A lower
 * revision is therefore only late if it was asked for before the answer shown
 * arrived. Asked for afterwards, it is the newest there is.
 */
function judge(shown: { revision: number; at: number } | undefined, revision: number, timing: AnswerTiming): Verdict {
  if (!shown || revision >= shown.revision) return "newer";
  return timing.sent < shown.at ? "late" : "rewound";
}

export function heldSettings(view: SettingsView, at = 0): HeldSettings {
  return {
    view,
    applied: Object.fromEntries(Object.keys(view.sections).map((id) => [id, { revision: view.revision, at }])),
    rewoundAt: 0
  };
}

/** Takes one section's answer to a save or an action, unless it is late. */
export function applySectionAnswer(held: HeldSettings, id: string, answer: SectionAnswer, timing: AnswerTiming): HeldSettings {
  const shown = held.applied[id];
  const verdict = judge(shown, answer.revision, timing);
  if (verdict === "late") return held;
  // A section still shown from before a restore this page already knows of is part of that restore.
  const restored = verdict === "rewound" && (shown?.at ?? 0) >= held.rewoundAt;
  return {
    view: {
      ...held.view,
      revision: restored ? answer.revision : Math.max(held.view.revision, answer.revision),
      sections: { ...held.view.sections, [id]: answer.section }
    },
    applied: { ...held.applied, [id]: { revision: answer.revision, at: timing.arrived } },
    rewoundAt: restored ? timing.arrived : held.rewoundAt
  };
}

/**
 * Takes everything read again. Each section follows the same rule as a single
 * answer, so a save answered while this was on its way is not undone.
 */
export function reloadedSettings(previous: HeldSettings | undefined, view: SettingsView, timing: AnswerTiming): HeldSettings {
  if (!previous) return heldSettings(view, timing.arrived);
  const verdicts = Object.keys(view.sections).map((id) => ({ id, verdict: judge(previous.applied[id], view.revision, timing) }));
  const late = verdicts.filter(({ verdict }) => verdict === "late").map(({ id }) => id);
  const restored = verdicts.some(({ id, verdict }) => verdict === "rewound" && previous.applied[id]!.at >= previous.rewoundAt);
  const read = { revision: view.revision, at: timing.arrived };
  return {
    view: {
      ...view,
      revision: Math.max(view.revision, ...late.map((id) => previous.applied[id]!.revision)),
      sections: { ...view.sections, ...Object.fromEntries(late.map((id) => [id, previous.view.sections[id]!])) }
    },
    applied: Object.fromEntries(verdicts.map(({ id, verdict }) => [id, verdict === "late" ? previous.applied[id]! : read])),
    rewoundAt: restored ? timing.arrived : previous.rewoundAt
  };
}
