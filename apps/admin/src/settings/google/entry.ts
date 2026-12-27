import type { SettingsEntry } from "../types.js";
import { googleNote, googleStatus } from "./google.js";
import { GoogleSection, GoogleSide } from "./GoogleSection.js";

/** The Google section of Settings: the owner's own Google client and the mail account it connects. */
export const googleSettingsEntry: SettingsEntry | undefined = {
  id: "google",
  label: "Google",
  group: "Connected",
  purpose: "Connect the restaurant's own Gmail address. For now you can send a test to yourself; emailing guests from it is not available yet.",
  component: GoogleSection,
  side: GoogleSide,
  status: googleStatus,
  note: googleNote
};
