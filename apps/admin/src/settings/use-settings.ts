import { useCallback, useEffect, useRef, useState } from "react";
import { messageOf } from "../admin-api.js";
import { ABOUT_SECTION_ID, needsOpeningRecorded } from "./about.js";
import { focusAfterMove } from "./section-focus.js";
import { applySectionAnswer, heldSettings, type HeldSettings, type SectionAnswer } from "./settings-answers.js";
import { loadSettings, runSectionAction } from "./settings-api.js";
import type { SettingsView } from "./types.js";

export interface LoadedSettings {
  settings: SettingsView | undefined;
  /** Why loading failed, in words for the owner. */
  error: string;
  load(): Promise<void>;
  /** Takes a section's answer to a save or an action. An answer older than the one shown is dropped. */
  onSection(id: string, answer: SectionAnswer): void;
}

export function useSettings(): LoadedSettings {
  const [held, setHeld] = useState<HeldSettings>();
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setError("");
    try {
      setHeld(heldSettings(await loadSettings()));
    } catch (cause) {
      setError(messageOf(cause, "Settings could not be loaded. Try again."));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const onSection = useCallback((id: string, answer: SectionAnswer) => {
    setHeld((previous) => previous && applySectionAnswer(previous, id, answer));
  }, []);

  // The server never checks for updates by itself until this has been recorded.
  // If recording fails it simply keeps not checking, so there is nothing to tell the owner.
  const settings = held?.view;
  const unrecorded = settings !== undefined && needsOpeningRecorded(settings);
  useEffect(() => {
    if (!unrecorded) return;
    runSectionAction(ABOUT_SECTION_ID, "opened")
      .then((outcome) => onSection(ABOUT_SECTION_ID, outcome))
      .catch(() => undefined);
  }, [unrecorded, onSection]);

  return { settings, error, load, onSection };
}

/**
 * Call the returned function just before Settings shows something else. Once
 * it does, focus moves to the opened section's heading, or back to the card
 * of the section that was left. Nothing moves when the page first loads.
 */
export function useFocusOnMove(currentId: string | undefined): () => void {
  const from = useRef<{ id: string | undefined }>();
  const latest = useRef(currentId);
  latest.current = currentId;
  useEffect(() => {
    const move = from.current;
    if (!move) return;
    from.current = undefined;
    const target = focusAfterMove(move.id, currentId);
    if (target) document.getElementById(target)?.focus();
  });
  return useCallback(() => { from.current = { id: latest.current }; }, []);
}
