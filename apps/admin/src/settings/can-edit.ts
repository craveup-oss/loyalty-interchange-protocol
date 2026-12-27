import { createContext, useContext } from "react";

/** False while someone who may only look is signed in. Settings provides it. */
export const SettingsCanEdit = createContext(true);

/** The shared controls read this and switch themselves off: sections need not. */
export function useCanEdit(): boolean {
  return useContext(SettingsCanEdit);
}
