import type { SaveState } from "./autosave.js";

/**
 * Says why a switch or choice went back to what it was. That a save is under
 * way, or worked, is shown once for the whole page in its header.
 */
export function SaveNote({ state }: { state: SaveState }) {
  if (state.phase !== "failed") return null;
  return <p className="settings-save failed" role="alert">Could not save. {state.message}</p>;
}
