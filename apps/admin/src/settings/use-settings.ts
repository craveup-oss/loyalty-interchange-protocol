import { useCallback, useEffect, useRef, useState } from "react";
import { messageOf } from "../admin-api.js";
import { ABOUT_SECTION_ID, needsOpeningRecorded } from "./about.js";
import { focusAfterMove } from "./section-focus.js";
import { applySectionAnswer, reloadedSettings, type HeldSettings, type SectionAnswer } from "./settings-answers.js";
import { loadSettings, runSectionAction } from "./settings-api.js";
import type { SettingsView } from "./types.js";

export interface LoadedSettings {
  settings: SettingsView | undefined;
  /** Why loading failed, in words for the owner. */
  error: string;
  load(): Promise<void>;
  /**
   * Follows a save or an action of one section and shows its answer. Pass the
   * request as it is sent, so answers that arrive out of order can be told apart.
   */
  track<T extends SectionAnswer>(id: string, request: Promise<T>): Promise<T>;
}

export function useSettings(): LoadedSettings {
  const [held, setHeld] = useState<HeldSettings>();
  const [error, setError] = useState("");
  const clock = useRef(0);
  const read = useCallback(async () => {
    const sent = ++clock.current;
    const view = await loadSettings();
    const timing = { sent, arrived: ++clock.current };
    setHeld((previous) => reloadedSettings(previous, view, timing));
  }, []);
  const load = useCallback(async () => {
    setError("");
    try {
      await read();
    } catch (cause) {
      setError(messageOf(cause, "Settings could not be loaded. Try again."));
    }
  }, [read]);
  useEffect(() => { void load(); }, [load]);
  const track = useCallback(async <T extends SectionAnswer>(id: string, request: Promise<T>): Promise<T> => {
    const sent = ++clock.current;
    const answer = await request;
    const timing = { sent, arrived: ++clock.current };
    setHeld((previous) => previous && applySectionAnswer(previous, id, answer, timing));
    return answer;
  }, []);

  // After a backup is restored the other sections on this page are older than the server's.
  // Reading them again is best effort: what is shown stays if it fails.
  const rewoundAt = held?.rewoundAt ?? 0;
  useEffect(() => {
    if (rewoundAt > 0) read().catch(() => undefined);
  }, [rewoundAt, read]);

  // The server never checks for updates by itself until this has been recorded.
  // If recording fails it simply keeps not checking, so there is nothing to tell the owner.
  const settings = held?.view;
  const unrecorded = settings !== undefined && needsOpeningRecorded(settings);
  useEffect(() => {
    if (!unrecorded) return;
    track(ABOUT_SECTION_ID, runSectionAction(ABOUT_SECTION_ID, "opened")).catch(() => undefined);
  }, [unrecorded, track]);

  return { settings, error, load, track };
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
