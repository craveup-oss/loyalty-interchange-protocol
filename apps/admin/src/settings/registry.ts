import { aboutNote, aboutStatus } from "./about.js";
import { AboutSection, AboutSide } from "./AboutSection.js";
import type { SettingsEntry } from "./types.js";

/**
 * Every Settings section. A new section is one component file plus one line
 * here, and its server half in packages/server/src/settings-sections.ts. The
 * groups keep their own fixed order; within a group, sections follow this list.
 */
export const settingsRegistry: SettingsEntry[] = [
  {
    id: "about",
    label: "About",
    group: "Your data · About",
    purpose: "What is installed on this server, and how it hears about new versions.",
    component: AboutSection,
    side: AboutSide,
    status: aboutStatus,
    note: aboutNote
  }
];
