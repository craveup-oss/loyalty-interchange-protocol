import { statSync } from "node:fs";
import { dailyCheckDue, updateCheckActions } from "./about-checks.js";
import type { SettingsService } from "./settings.js";
import {
  SettingsError,
  settingsSection,
  type RegisteredSettingsSection,
  type SettingsSectionSnapshot,
  type SettingsValues
} from "./settings-section.js";
import type { SectionFacts } from "./settings-status.js";
import type { TelemetryStatus } from "./telemetry.js";
import { RELEASED_VERSION, isNewerVersion, latestRelease, type UpdateCheck } from "./update-check.js";

export const ABOUT_SECTION_ID = "about";

export interface AboutSettings {
  /** The owner's switch for the automatic check. */
  check_daily: boolean;
  /** "Not now": the newer version the owner does not want to hear about again. */
  dismissed_version?: string;
  /** When someone who may change settings first opened Settings. */
  settings_opened_at?: string;
  /** When GitHub was last asked, by the button or automatically, whether or not it answered. */
  last_attempt_at?: string;
  /** The last check that got an answer. */
  update_check?: UpdateCheck;
}

export interface AboutSectionOptions {
  version: string;
  storage: { driver: string; persistent: boolean };
  databaseBytes?: () => Promise<number | undefined>;
  telemetry: () => TelemetryStatus;
  /** False when whoever runs the server turned update checks off. Then nothing is ever asked. */
  updateChecks?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

/** Bytes on disk for a SQLite database, including its write-ahead log. */
export function sqliteDatabaseBytes(path: string): number | undefined {
  if (path === ":memory:") return undefined;
  try {
    const log = statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    return statSync(path).size + log;
  } catch {
    return undefined;
  }
}

function ownerChange(input: Record<string, unknown>, current: AboutSettings): AboutSettings {
  const { check_daily: daily = current.check_daily, dismissed_version: dismissed, ...rest } = input;
  if (Object.keys(rest).length > 0) throw new SettingsError("That cannot be changed here.");
  if (typeof daily !== "boolean") throw new SettingsError("Choose on or off.");
  if (dismissed !== undefined && (typeof dismissed !== "string" || !RELEASED_VERSION.test(dismissed))) {
    throw new SettingsError("That is not a version of OpenRegulars.");
  }
  return { ...current, check_daily: daily, ...(dismissed === undefined ? {} : { dismissed_version: dismissed }) };
}

type About = SettingsSectionSnapshot<AboutSettings>;

/** What About says about itself; `newer` compares a remembered check with the version running now. */
function aboutWords(options: AboutSectionOptions) {
  const allowed = options.updateChecks !== false;
  const name = options.version === "unknown" ? "OpenRegulars (version unknown)" : `OpenRegulars ${options.version}`;
  const newer = (values: AboutSettings): boolean | undefined =>
    values.update_check ? isNewerVersion(values.update_check.latest_version, options.version) : undefined;

  function facts({ values }: About): SectionFacts {
    if (!allowed) return { on: true, main: name, quiet: "Update checks are switched off" };
    const latest = values.update_check?.latest_version;
    if (!latest) return { on: true, main: name, quiet: "Not checked for updates yet" };
    const isNewer = newer(values);
    if (isNewer === undefined) return { on: true, main: name, quiet: `The latest release is ${latest}` };
    return { on: true, main: name, quiet: isNewer ? `Version ${latest} is available` : "Up to date when last checked" };
  }

  async function info({ values }: About): Promise<SettingsValues> {
    const bytes = await options.databaseBytes?.().catch(() => undefined);
    const isNewer = newer(values);
    return {
      version: options.version,
      database: { ...options.storage, ...(bytes === undefined ? {} : { size_bytes: bytes }) },
      telemetry: options.telemetry(),
      ...(allowed ? {} : { update_checks_off: true }),
      ...(allowed && values.update_check
        ? { update: { ...values.update_check, ...(isNewer === undefined ? {} : { newer: isNewer }) } }
        : {})
    };
  }

  function shell({ values }: About): SettingsValues {
    const found = values.update_check;
    const tell = allowed && found !== undefined && newer(values) === true &&
      values.dismissed_version !== found.latest_version;
    return {
      product_version: options.version,
      ...(tell ? { update_notice: { latest_version: found.latest_version, release_url: found.release_url } } : {})
    };
  }

  return { facts, info, shell };
}

/** Settings > About: what is installed, and whether a newer version is out. */
export function aboutSection(options: AboutSectionOptions): RegisteredSettingsSection {
  const now = options.now ?? (() => new Date());
  return settingsSection<AboutSettings>({
    id: ABOUT_SECTION_ID,
    defaults: () => ({ check_daily: true }),
    validate: ownerChange,
    ...aboutWords(options),
    actions: updateCheckActions({
      allowed: options.updateChecks !== false,
      check: (): Promise<UpdateCheck> => latestRelease(options.fetchImpl ?? fetch, now()),
      now
    })
  });
}

/**
 * Runs the automatic check when one is due. Call it when the Admin is used,
 * never at startup. Resolves true when GitHub answered. A failure waits for
 * the next day: About only ever shows the last answer GitHub gave.
 */
export async function dailyUpdateCheck(settings: SettingsService, now: () => Date = () => new Date()): Promise<boolean> {
  if (!settings.sectionIds().includes(ABOUT_SECTION_ID)) return false;
  if (!settings.actionNames(ABOUT_SECTION_ID).includes("daily-check")) return false;
  if (!dailyCheckDue(settings.read<AboutSettings>(ABOUT_SECTION_ID), now())) return false;
  try {
    const { result } = await settings.run(ABOUT_SECTION_ID, "daily-check", {}, "server");
    return (result as { checked: boolean }).checked;
  } catch {
    return false;
  }
}
