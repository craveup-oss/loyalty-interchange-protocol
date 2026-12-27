import { useCallback, useReducer } from "react";
import { messageOf } from "../admin-api.js";

export type SaveState =
  | { phase: "idle" }
  | { phase: "saving" }
  | { phase: "saved" }
  | { phase: "failed"; message: string };

export interface AutosaveModel<T> {
  /** Changes the owner made that the server has not confirmed yet. */
  edits: Partial<T>;
  state: SaveState;
}

export type AutosaveAction<T> =
  | { type: "change"; patch: Partial<T> }
  | { type: "saved"; patch: Partial<T> }
  | { type: "failed"; patch: Partial<T>; message: string };

export function initialAutosave<T>(): AutosaveModel<T> {
  return { edits: {}, state: { phase: "idle" } };
}

/** Drops a finished patch, unless the owner has changed that control again since. */
function withoutPatch<T>(edits: Partial<T>, patch: Partial<T>): Partial<T> {
  return Object.fromEntries(
    Object.entries(edits).filter(([key, value]) =>
      !(key in patch) || !Object.is(value, (patch as Record<string, unknown>)[key])
    )
  ) as Partial<T>;
}

export function autosaveReducer<T>(model: AutosaveModel<T>, action: AutosaveAction<T>): AutosaveModel<T> {
  if (action.type === "change") {
    return { edits: { ...model.edits, ...action.patch }, state: { phase: "saving" } };
  }
  const edits = withoutPatch(model.edits, action.patch);
  if (action.type === "failed") return { edits, state: { phase: "failed", message: action.message } };
  return { edits, state: Object.keys(edits).length > 0 ? { phase: "saving" } : { phase: "saved" } };
}

export function autosaveDraft<T extends object>(saved: T, model: AutosaveModel<T>): T {
  return { ...saved, ...model.edits };
}

export interface Autosave<T> {
  /** What the controls show: the saved values plus changes still being saved. */
  draft: T;
  state: SaveState;
  /** Shows the change at once, saves it, and puts the control back if that fails. */
  change(patch: Partial<T>): Promise<boolean>;
}

export function useAutosave<T extends object>(
  saved: T,
  save: (patch: Partial<T>) => Promise<unknown>
): Autosave<T> {
  const [model, dispatch] = useReducer(autosaveReducer<T>, undefined, initialAutosave<T>);
  const change = useCallback(async (patch: Partial<T>) => {
    dispatch({ type: "change", patch });
    try {
      await save(patch);
      dispatch({ type: "saved", patch });
      return true;
    } catch (cause) {
      dispatch({ type: "failed", patch, message: messageOf(cause, "Try again.") });
      return false;
    }
  }, [save]);
  return { draft: autosaveDraft(saved, model), state: model.state, change };
}
