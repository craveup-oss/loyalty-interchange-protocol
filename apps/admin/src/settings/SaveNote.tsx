import type { SaveState } from "./autosave.js";

/** The visible "Saved" or "Could not save" beside controls that save on their own. */
export function SaveNote({ state }: { state: SaveState }) {
  if (state.phase === "idle") return null;
  if (state.phase === "failed") {
    return <p className="settings-save failed" role="alert">Could not save. {state.message}</p>;
  }
  return <p className="settings-save" role="status">{state.phase === "saving" ? "Saving…" : "Saved"}</p>;
}
