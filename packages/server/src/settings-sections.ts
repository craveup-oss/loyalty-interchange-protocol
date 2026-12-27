import type { AsyncStateStore } from "@loyalty-interchange/storage";
import { aboutSection } from "./about-section.js";
import { AiUsageStore, type AiUsageState } from "./ai-usage-store.js";
import { SECRET_KEY_ENV, SecretBox, resolveSecretKey } from "./secrets.js";
import { aiSettingsSection } from "./settings-ai.js";
import type { SettingsSectionContext } from "./settings-context.js";
import { googleSettingsSection } from "./settings-google.js";
import { SettingsService, type RegisteredSettingsSection, type SettingsState } from "./settings.js";
import { resolveUpdateCheck } from "./update-check.js";
import { productVersion } from "./version.js";

export type { SettingsSectionContext } from "./settings-context.js";

/**
 * Every Settings section this server offers. A new section is one line here. A section
 * whose file returns nothing does not exist yet and is left out.
 */
export function settingsSections(context: SettingsSectionContext): RegisteredSettingsSection[] {
  return [
    aiSettingsSection(context),
    googleSettingsSection(context),
    aboutSection({
      version: productVersion(),
      storage: { driver: context.storage.driver, persistent: context.storage.persistent },
      telemetry: () => context.telemetry.status(),
      updateChecks: context.updateChecks ?? true,
      ...(context.databaseBytes ? { databaseBytes: context.databaseBytes } : {})
    })
  ].filter((section): section is RegisteredSettingsSection => section !== undefined);
}

export interface PlatformSettingsOptions extends Omit<SettingsSectionContext, "aiUsage" | "allowPrivateAiAddresses"> {
  store: AsyncStateStore<SettingsState>;
  /** Where AI requests are counted. Closed, and cleared on a reset, together with Settings. */
  aiUsageStore: AsyncStateStore<AiUsageState>;
  /** Left out means false: see SettingsSectionContext. */
  allowPrivateAiAddresses?: boolean;
  driver: "sqlite" | "postgres";
  /** Keeps one tenant's secrets unreadable to another on a shared database. */
  scope: string;
  databasePath?: string;
  /** Master key for saved secrets. Defaults to LIP_SECRET_KEY. */
  secretKey?: string;
  reset?: boolean;
}

/** Settings as both platforms build them: the registered sections over one store. */
export async function createPlatformSettings(options: PlatformSettingsOptions): Promise<SettingsService> {
  let secrets: SecretBox;
  let updateChecks: boolean;
  try {
    updateChecks = options.updateChecks ?? resolveUpdateCheck(process.env);
    secrets = new SecretBox({
      source: resolveSecretKey({
        env: { [SECRET_KEY_ENV]: options.secretKey ?? process.env[SECRET_KEY_ENV] },
        driver: options.driver,
        ...(options.databasePath ? { databasePath: options.databasePath } : {})
      }),
      scope: options.scope
    });
    if (options.reset) await options.aiUsageStore.clear();
  } catch (error) {
    await options.store.close();
    await options.aiUsageStore.close();
    throw error;
  }
  const aiUsage = new AiUsageStore({ store: options.aiUsageStore });
  const { store, aiUsageStore: _counted, ...context } = options;
  return SettingsService.create({
    store,
    secrets,
    sections: settingsSections({ ...context, updateChecks, aiUsage, allowPrivateAiAddresses: options.allowPrivateAiAddresses === true }),
    closeWith: [aiUsage],
    ...(options.reset ? { reset: true } : {})
  });
}
