import type { AiTransport } from "./ai/types.js";
import { aiSectionActions } from "./settings-ai-actions.js";
import { aiSectionWords } from "./settings-ai-info.js";
import { afterAiSave, aiSectionDefaults, validateAiValues, type AiSectionValues } from "./settings-ai-values.js";
import type { SettingsSectionContext } from "./settings-context.js";
import { settingsSection, type RegisteredSettingsSection } from "./settings-section.js";

export const AI_SECTION_ID = "ai";

/** For tests: how requests leave, and what time it is. Servers leave both unset. */
export interface AiSectionSeams {
  transport?: AiTransport;
  now?: () => Date;
}

/**
 * Settings > AI provider. The server asks a provider something only when an owner or admin's
 * screen asks it to: "Test connection" and "Try it" on a click, and the model list on a click
 * or, while AI is on, when that screen opens or the service, address or key changes.
 */
export function aiSettingsSection(context: SettingsSectionContext, seams: AiSectionSeams = {}): RegisteredSettingsSection | undefined {
  const allowPrivate = context.allowPrivateAiAddresses;
  const now = seams.now ?? (() => new Date());
  const shared = { allowPrivate, usage: context.aiUsage, now };
  return settingsSection<AiSectionValues>({
    id: AI_SECTION_ID,
    defaults: () => aiSectionDefaults(allowPrivate),
    validate: (input, current) => validateAiValues(input, current, allowPrivate),
    // Not marked required: whether a key is needed depends on the card, so the section says so itself.
    secrets: { api_key: { label: "API key" } },
    afterSave: (save) => afterAiSave(save, allowPrivate),
    ...aiSectionWords(shared),
    actions: aiSectionActions({ ...shared, transport: seams.transport })
  });
}
