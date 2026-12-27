/** Every save on the Settings page, counted for the one indicator in its header. */
export interface PageSave {
  saving: number;
  failed: boolean;
}

export const initialPageSave: PageSave = { saving: 0, failed: false };

export function pageSaveReducer(state: PageSave, action: { type: "started" | "saved" | "failed" }): PageSave {
  if (action.type === "started") {
    // A new attempt clears an old failure, unless other saves are still running beside it.
    return { saving: state.saving + 1, failed: state.saving > 0 && state.failed };
  }
  const saving = Math.max(0, state.saving - 1);
  return { saving, failed: state.failed || action.type === "failed" };
}

export function pageSaveLabel(state: PageSave): "Saving…" | "Could not save" | "All changes saved" {
  if (state.saving > 0) return "Saving…";
  return state.failed ? "Could not save" : "All changes saved";
}
