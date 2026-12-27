import { AboutSection } from "./AboutSection.js";
import type { SettingsEntry } from "./types.js";

/**
 * Every Settings section, in the order the overview shows them. A new section
 * is one component file plus one line here, and its server half in
 * packages/server/src/settings-sections.ts.
 */
export const settingsRegistry: SettingsEntry[] = [
  { id: "about", label: "About", group: "This install", component: AboutSection }
];
