import { aboutNote, aboutStatus } from "./about.js";
import { AboutSection, AboutSide } from "./AboutSection.js";
import { aiSettingsEntry } from "./ai/entry.js";
import { googleSettingsEntry } from "./google/entry.js";
import type { SettingsEntry } from "./types.js";

const about: SettingsEntry = {
  id: "about",
  label: "About",
  group: "Your data · About",
  purpose: "What is installed on this server, and how it hears about new versions.",
  component: AboutSection,
  side: AboutSide,
  status: aboutStatus,
  note: aboutNote
};

/**
 * Every Settings section. A new section is one entry file plus one line here,
 * and its server half in packages/server/src/settings-sections.ts. An entry
 * that is still undefined has not been built and is left out. The groups keep
 * their own fixed order; within a group, sections follow this list.
 */
export const settingsRegistry: SettingsEntry[] = [aiSettingsEntry, googleSettingsEntry, about]
  .filter((entry): entry is SettingsEntry => entry !== undefined);
