/** Every save on the Settings page, counted for the one indicator in its header. */
export interface PageSave {
  saving: number;
  /** Fields holding typed text that has not been sent yet. */
  typing: number;
  /** Fields showing text that is held back and will not be sent as it stands. */
  held: number;
  failed: boolean;
}

export type PageSaveStep = "started" | "saved" | "failed" | "typing" | "typed" | "held" | "released";

export const initialPageSave: PageSave = { saving: 0, typing: 0, held: 0, failed: false };

export function pageSaveReducer(state: PageSave, action: { type: PageSaveStep }): PageSave {
  if (action.type === "typing") return { ...state, typing: state.typing + 1 };
  if (action.type === "typed") return { ...state, typing: Math.max(0, state.typing - 1) };
  if (action.type === "held") return { ...state, held: state.held + 1 };
  if (action.type === "released") return { ...state, held: Math.max(0, state.held - 1) };
  if (action.type === "started") {
    // A new attempt clears an old failure, unless other saves are still running beside it.
    return { ...state, saving: state.saving + 1, failed: state.saving > 0 && state.failed };
  }
  return { ...state, saving: Math.max(0, state.saving - 1), failed: state.failed || action.type === "failed" };
}

export type PageSaveLabel = "Saving…" | "Could not save" | "Not everything is saved" | "All changes saved";

export function pageSaveLabel(state: PageSave): PageSaveLabel {
  if (state.saving > 0 || state.typing > 0) return "Saving…";
  if (state.failed) return "Could not save";
  return state.held > 0 ? "Not everything is saved" : "All changes saved";
}

/**
 * One field's say in whether text is held back. It reports "held" and
 * "released" only when its answer changes, so saying the same thing twice
 * never counts twice and never releases what another field holds.
 */
export function heldText(report: (step: "held" | "released") => void): (holding: boolean) => void {
  let reported = false;
  return (holding) => {
    if (holding === reported) return;
    reported = holding;
    report(holding ? "held" : "released");
  };
}
