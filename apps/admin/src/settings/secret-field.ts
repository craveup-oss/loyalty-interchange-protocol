import type { SaveState } from "./autosave.js";
import type { SecretSummary } from "./secret-state.js";

/** "enter": the input is shown. "saved": Replace and Remove. "look": the state only. */
export type SecretFieldMode = "enter" | "saved" | "look";

export function secretFieldMode(summary: SecretSummary, canEdit: boolean, replacing: boolean): SecretFieldMode {
  if (!canEdit || !summary.canEnter) return "look";
  return summary.saved && !replacing ? "saved" : "enter";
}

export interface SecretFieldState {
  /** What is typed and not saved yet. It never holds a saved value. */
  text: string;
  replacing: boolean;
  saving: SaveState;
}

export type SecretFieldAction =
  | { type: "typed"; text: string }
  | { type: "replace" }
  | { type: "cancel" }
  | { type: "saving" }
  | { type: "saved" }
  | { type: "failed"; message: string };

export const initialSecretField: SecretFieldState = { text: "", replacing: false, saving: { phase: "idle" } };

export function secretFieldReducer(state: SecretFieldState, action: SecretFieldAction): SecretFieldState {
  switch (action.type) {
    case "typed": return { ...state, text: action.text };
    case "replace": return { ...state, replacing: true };
    case "cancel": return { ...state, text: "", replacing: false };
    case "saving": return { ...state, saving: { phase: "saving" } };
    case "saved": return { text: "", replacing: false, saving: { phase: "saved" } };
    case "failed": return { ...state, saving: { phase: "failed", message: action.message } };
  }
}

/** The value to send, or undefined when nothing was typed. */
export function secretToSave(text: string): string | undefined {
  return text.trim() || undefined;
}
