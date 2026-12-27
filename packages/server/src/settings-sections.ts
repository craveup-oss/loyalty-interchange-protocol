import type { AsyncStateStore } from "@loyalty-interchange/storage";
import { aboutSection } from "./about-section.js";
import { SECRET_KEY_ENV, SecretBox, resolveSecretKey } from "./secrets.js";
import { SettingsService, type RegisteredSettingsSection, type SettingsState } from "./settings.js";
import type { TelemetryService } from "./telemetry.js";
import { productVersion } from "./version.js";

/** What sections may need from the platform that hosts them. */
export interface SettingsSectionContext {
  storage: { driver: string; persistent: boolean };
  databaseBytes?: () => Promise<number | undefined>;
  telemetry: TelemetryService;
}

/** Every Settings section this server offers. A new section is one line here. */
export function settingsSections(context: SettingsSectionContext): RegisteredSettingsSection[] {
  return [
    aboutSection({
      version: productVersion(),
      storage: { driver: context.storage.driver, persistent: context.storage.persistent },
      telemetry: () => context.telemetry.status(),
      ...(context.databaseBytes ? { databaseBytes: context.databaseBytes } : {})
    })
  ];
}

export interface PlatformSettingsOptions extends SettingsSectionContext {
  store: AsyncStateStore<SettingsState>;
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
  try {
    secrets = new SecretBox({
      source: resolveSecretKey({
        env: { [SECRET_KEY_ENV]: options.secretKey ?? process.env[SECRET_KEY_ENV] },
        driver: options.driver,
        ...(options.databasePath ? { databasePath: options.databasePath } : {})
      }),
      scope: options.scope
    });
  } catch (error) {
    await options.store.close();
    throw error;
  }
  return SettingsService.create({
    store: options.store,
    secrets,
    sections: settingsSections(options),
    ...(options.reset ? { reset: true } : {})
  });
}
