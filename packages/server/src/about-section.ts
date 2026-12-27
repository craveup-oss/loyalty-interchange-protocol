import { statSync } from "node:fs";
import type { SettingsService } from "./settings.js";
import {
  SettingsError,
  settingsSection,
  type RegisteredSettingsSection,
  type SettingsActionContext
} from "./settings-section.js";
import type { TelemetryStatus } from "./telemetry.js";
import { RELEASED_VERSION, isNewerVersion, latestRelease, type UpdateCheck } from "./update-check.js";

export const ABOUT_SECTION_ID = "about";
const RECHECK_AFTER_MS = 60_000;
const FIRST_CHECK_AFTER_MS = 24 * 60 * 60 * 1_000;

export interface AboutSettings {
  /** The owner's switch for the automatic check. */
  check_daily: boolean;
  /** "Not now": the newer version the owner does not want to hear about again. */
  dismissed_version?: string;
  /** When someone who may change settings first opened Settings. */
  settings_opened_at?: string;
  /** The last day (UTC) with an automatic check, whether or not it worked. */
  daily_attempt_on?: string;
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

class NotDue extends Error {}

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

function dayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * The automatic check waits until a day after someone who may change settings
 * first opened Settings, where its switch is, so it can be switched off before
 * it has ever run. After that it runs at most once a day.
 */
function dailyCheckDue(values: AboutSettings, now: Date): boolean {
  const today = dayOf(now);
  return values.check_daily &&
    values.settings_opened_at !== undefined &&
    now.getTime() - Date.parse(values.settings_opened_at) >= FIRST_CHECK_AFTER_MS &&
    values.daily_attempt_on !== today &&
    values.update_check?.checked_at.slice(0, 10) !== today;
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

/** Settings > About: what is installed, and whether a newer version is out. */
export function aboutSection(options: AboutSectionOptions): RegisteredSettingsSection {
  const now = options.now ?? (() => new Date());
  const allowed = options.updateChecks !== false;
  const check = (): Promise<UpdateCheck> => latestRelease(options.fetchImpl ?? fetch, now());
  const name = options.version === "unknown"
    ? "OpenRegulars (version unknown)"
    : `OpenRegulars ${options.version}`;
  const newer = (values: AboutSettings): boolean | undefined =>
    values.update_check ? isNewerVersion(values.update_check.latest_version, options.version) : undefined;
  /** The automatic check. It decides for itself whether one is due. */
  const dailyCheck = async ({ change }: SettingsActionContext<AboutSettings>): Promise<{ checked: boolean }> => {
    try {
      // Today is taken before GitHub is asked, so a failure or a second server cannot ask again.
      await change((current) => {
        if (!dailyCheckDue(current, now())) throw new NotDue();
        return { ...current, daily_attempt_on: dayOf(now()) };
      });
    } catch (error) {
      if (error instanceof NotDue) return { checked: false };
      throw error;
    }
    const found = await check();
    await change((current) => ({ ...current, update_check: found }));
    return { checked: true };
  };
  return settingsSection<AboutSettings>({
    id: ABOUT_SECTION_ID,
    defaults: () => ({ check_daily: true }),
    validate: ownerChange,
    facts({ values }) {
      if (!allowed) return { on: true, main: name, quiet: "Update checks are switched off" };
      const latest = values.update_check?.latest_version;
      if (!latest) return { on: true, main: name, quiet: "Not checked for updates yet" };
      const isNewer = newer(values);
      if (isNewer === undefined) return { on: true, main: name, quiet: `The latest release is ${latest}` };
      return { on: true, main: name, quiet: isNewer ? `Version ${latest} is available` : "Up to date when last checked" };
    },
    async info({ values }) {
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
    },
    shell({ values }) {
      const found = values.update_check;
      const tell = allowed && found !== undefined && newer(values) === true &&
        values.dismissed_version !== found.latest_version;
      return {
        product_version: options.version,
        ...(tell ? { update_notice: { latest_version: found.latest_version, release_url: found.release_url } } : {})
      };
    },
    actions: {
      /** The "Check for updates" button. */
      "check-updates": async ({ values, change }) => {
        if (!allowed) throw new SettingsError("Update checks are switched off on this server.", "update_check_off", 409);
        const last = values.update_check ? Date.parse(values.update_check.checked_at) : undefined;
        if (last !== undefined && now().getTime() - last < RECHECK_AFTER_MS) return { checked: false };
        const found = await check();
        await change((current) => ({ ...current, update_check: found }));
        return { checked: true };
      },
      /** Settings was opened by someone who may change it. Only the first time is kept. */
      opened: async ({ values, change }) => {
        if (values.settings_opened_at) return { first: false };
        await change((current) => current.settings_opened_at
          ? current
          : { ...current, settings_opened_at: now().toISOString() });
        return { first: true };
      },
      // On a server whose operator turned update checks off, the automatic check does not exist.
      ...(allowed ? { "daily-check": dailyCheck } : {})
    }
  });
}

/**
 * Runs today's automatic check when one is due. Call it when the Admin is
 * used, never at startup. Resolves true when GitHub answered. A failure waits
 * for tomorrow: About only ever shows the last answer GitHub gave.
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
