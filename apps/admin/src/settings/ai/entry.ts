import type { SettingsEntry } from "../types.js";
import { AiSection } from "./AiSection.js";
import { AiSide } from "./AiSide.js";
import { aiNote } from "./ai.js";

/** The AI provider section of Settings, in the group "Writing", with the id "ai". */
export const aiSettingsEntry: SettingsEntry | undefined = {
  id: "ai",
  label: "AI provider",
  group: "Writing",
  purpose: "Which AI service writes drafts for you, how it should sound, and where your data goes when it does.",
  component: AiSection,
  side: AiSide,
  note: aiNote
};
