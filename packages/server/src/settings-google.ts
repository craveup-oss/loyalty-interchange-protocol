import type { SettingsSectionContext } from "./settings-context.js";
import type { RegisteredSettingsSection } from "./settings.js";

/**
 * The Google section of Settings. This file is its home on the server: build it here with
 * settingsSection() and return it. The address Google sends the owner back to is one of the
 * section's own `routes`. While this returns undefined, Settings has no Google section and
 * Admin hides its half.
 */
export function googleSettingsSection(_context: SettingsSectionContext): RegisteredSettingsSection | undefined {
  return undefined;
}
