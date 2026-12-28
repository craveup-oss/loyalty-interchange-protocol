import { createContext, useContext, useEffect, useRef } from "react";
import { heldText, type PageSaveStep } from "./page-save.js";

/** False while someone who may only look is signed in. Settings provides it. */
export const SettingsCanEdit = createContext(true);

/** The shared controls read this and switch themselves off: sections need not. */
export function useCanEdit(): boolean {
  return useContext(SettingsCanEdit);
}

/**
 * How a field tells the page it holds typed text not yet sent ("typing"), and
 * that it has handed that text over or dropped it ("typed"). "held" and
 * "released" are for text that stays on screen unsaved: use useHeldText.
 */
export const SettingsTyping = createContext<(step: Exclude<PageSaveStep, "started" | "saved" | "failed">) => void>(() => undefined);

/**
 * Call in a field's component with true while the field shows text that is not
 * saved and will not be sent as it stands, such as an address that cannot be
 * read. The page then says "Not everything is saved". It lets go when this
 * becomes false and when the field leaves the page.
 */
export function useHeldText(holding: boolean): void {
  const report = useContext(SettingsTyping);
  const latest = useRef(report);
  latest.current = report;
  const say = useRef<(holding: boolean) => void>();
  say.current ??= heldText((step) => latest.current(step));
  useEffect(() => say.current?.(holding), [holding]);
  useEffect(() => () => say.current?.(false), []);
}
