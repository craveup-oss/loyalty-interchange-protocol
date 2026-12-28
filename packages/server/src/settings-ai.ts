import type { SettingsSectionContext } from "./settings-context.js";
import type { RegisteredSettingsSection } from "./settings.js";

/**
 * The AI provider section of Settings. This file is its home on the server: build it here
 * with settingsSection() and return it. While this returns undefined, Settings has no AI
 * section and Admin hides its half.
 */
export function aiSettingsSection(_context: SettingsSectionContext): RegisteredSettingsSection | undefined {
  return undefined;
}
