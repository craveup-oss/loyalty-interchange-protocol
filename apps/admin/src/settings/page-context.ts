import { createContext, useContext } from "react";

/** False while someone who may only look is signed in. Settings provides it. */
export const SettingsCanEdit = createContext(true);

/** The shared controls read this and switch themselves off: sections need not. */
export function useCanEdit(): boolean {
  return useContext(SettingsCanEdit);
}

/**
 * How a text field tells the page it holds typed text not yet sent ("typing"),
 * and that it has handed that text over or dropped it ("typed").
 */
export const SettingsTyping = createContext<(step: "typing" | "typed") => void>(() => undefined);
