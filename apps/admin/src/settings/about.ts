import { formatNumber } from "../format.js";
import type { SecretStorage, SectionStatus, SectionView, SettingsView } from "./types.js";

export const ABOUT_SECTION_ID = "about";
/** The AI provider section, once it exists: About lists what it is set to. */
export const AI_SECTION_ID = "ai";

/** What About keeps on the server, as far as the browser uses it. */
export interface AboutValues {
  check_daily?: boolean;
  settings_opened_at?: string;
}

export interface AboutUpdate {
  checked_at: string;
  latest_version: string;
  release_url: string;
  /** Missing when the two versions could not be compared. */
  newer?: boolean;
}

export interface AboutInfo {
  version?: string;
  database?: { driver: string; persistent: boolean; size_bytes?: number };
  telemetry?: { enabled: boolean; endpoint_host?: string; last_sent_at?: string };
  update?: AboutUpdate;
  /** Set when whoever runs the server turned update checks off (LIP_UPDATE_CHECK=false). */
  update_checks_off?: true;
}

export const SETUP_GUIDE_URL = "https://github.com/craveup-oss/openregulars/blob/main/docs/getting-started.md";

const DAY_MS = 86_400_000;
const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** "today at 10:53 AM", in the browser's own time zone. */
export function checkedLabel(checkedAt: string, now: Date): string {
  const at = new Date(checkedAt);
  const daysAgo = Math.round((startOfDay(now) - startOfDay(at)) / DAY_MS);
  const when = daysAgo === 0 ? "today" : daysAgo === 1 ? "yesterday" : day.format(at);
  return `${when} at ${time.format(at)}`;
}

/** Says "the latest" only when a check succeeded and found nothing newer. */
export function updateSentence(version: string, update: AboutUpdate | undefined, now: Date): string {
  if (!update) return "Not checked for updates yet.";
  const checked = `Checked ${checkedLabel(update.checked_at, now)}.`;
  if (update.newer === undefined) return `The latest release is ${update.latest_version}. ${checked}`;
  return update.newer
    ? `Version ${update.latest_version} is out. You have ${version}. ${checked}`
    : `You have ${version}, the latest. ${checked}`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${formatNumber(Math.round(bytes / 107_374_182.4) / 10)} GB`;
  if (bytes >= 1_048_576) return `${formatNumber(Math.round(bytes / 1_048_576))} MB`;
  return `${formatNumber(Math.ceil(bytes / 1024))} KB`;
}

export function databaseLine(database: AboutInfo["database"]): string {
  if (!database) return "Not known.";
  if (!database.persistent) return "Kept in memory only. Everything is erased when the server stops.";
  const kind = database.driver === "sqlite"
    ? "SQLite, a file on this server."
    : database.driver === "postgres" ? "Postgres." : `${database.driver}.`;
  return database.size_bytes === undefined ? kind : `${kind} ${formatBytes(database.size_bytes)}.`;
}

export function signInLine(defaultLocalKey: boolean | undefined, otherKeys: number): string {
  if (defaultLocalKey) {
    return "This computer signs in by itself with the built-in local key. Set your own key before putting OpenRegulars on the internet.";
  }
  const main = defaultLocalKey === undefined ? "With an Admin key." : "With the Admin key set on the server.";
  if (otherKeys === 0) return main;
  return `${main} ${formatNumber(otherKeys)} other ${otherKeys === 1 ? "key is" : "keys are"} in use.`;
}

export function telemetryLine(telemetry: AboutInfo["telemetry"]): string {
  if (!telemetry) return "Not known.";
  if (!telemetry.enabled) return "Off. OpenRegulars sends no usage reports.";
  const sent = telemetry.last_sent_at
    ? ` Last sent ${new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(telemetry.last_sent_at))}.`
    : "";
  return `On. At most once a day this server sends an anonymous report to ${telemetry.endpoint_host ?? "the address set on the server"}: a random install number, the Node.js version, the database kind and the list of features. Nothing about guests, orders or your restaurant.${sent}`;
}

/** Usage reports are switched by the server's environment, never from Settings. */
export function usageReportsNote(telemetry: AboutInfo["telemetry"]): string {
  const fixed = "This is decided where the server is set up, so it cannot be changed here.";
  return telemetry?.enabled
    ? `${fixed} Whoever runs the server can switch it off with LIP_TELEMETRY_ENABLED.`
    : `${fixed} It stays off unless whoever runs the server sets LIP_TELEMETRY_ENABLED and LIP_TELEMETRY_ENDPOINT.`;
}

export function versionName(version: string | undefined): string {
  return version === undefined || version === "unknown" ? "OpenRegulars (version unknown)" : `OpenRegulars ${version}`;
}

/** What the daily switch does. `waits`: no automatic check has been possible yet. */
export function dailyCheckSentence(waits: boolean): string {
  const always = "At most once a day, and only while OpenRegulars is being used, this server asks GitHub for the latest release. It sends nothing about you, your guests or this server.";
  return waits
    ? `${always} The first check waits until a day after Settings was first opened, so you can switch this off before it ever runs.`
    : always;
}

export const UPDATE_CHECKS_OFF_NOTE =
  "Whoever runs this server switched update checks off (LIP_UPDATE_CHECK), so it asks GitHub nothing and this cannot be changed here.";

/** The overview card: the server's words, with the last check in this browser's time. */
export function aboutStatus(section: SectionView, now: Date = new Date()): SectionStatus {
  const { update, update_checks_off: off } = (section.info ?? {}) as AboutInfo;
  if (off) return { tone: section.status.tone, main: section.status.main, quiet: "Update checks are switched off" };
  const daily = (section.values as AboutValues).check_daily !== false;
  const quiet = !update
    ? daily ? "Checks for updates daily" : "Not checking for updates"
    : update.newer === undefined
      ? `The latest release is ${update.latest_version}`
      : update.newer
        ? `Version ${update.latest_version} is out`
        : `Up to date. Last checked ${checkedLabel(update.checked_at, now)}`;
  return { tone: section.status.tone, main: section.status.main, quiet };
}

export function aboutNote(section: SectionView): string {
  const { version } = (section.info ?? {}) as AboutInfo;
  return version && version !== "unknown" ? `v${version}` : "Version unknown";
}

/** True until a day after Settings was first opened: no automatic check has been possible yet. */
export function firstCheckWaits(values: AboutValues, now: Date, checksOff = false): boolean {
  if (checksOff || values.check_daily === false) return false;
  return !values.settings_opened_at || now.getTime() - Date.parse(values.settings_opened_at) < DAY_MS;
}

/** The server waits for this before it ever checks for updates by itself. */
export function needsOpeningRecorded(settings: SettingsView): boolean {
  const about = settings.sections[ABOUT_SECTION_ID];
  return settings.can_edit && about !== undefined && !(about.values as AboutValues).settings_opened_at;
}

export function sidebarFooter(version: string | undefined): string {
  if (version === undefined) return "Local workspace";
  return version === "unknown" ? "Self-hosted" : `Self-hosted · v${version}`;
}

export function secretKeyLine(storage: SecretStorage): string {
  if (!storage.available) return storage.message ?? "Passwords and keys cannot be saved on this server yet.";
  if (storage.source === "key_file") {
    return "Protected by a key file kept next to the database. Back it up with the database: without it, saved connections must be entered again.";
  }
  if (storage.source === "memory") {
    return "Protected by a key that lasts only until the server stops, like the rest of this in-memory database.";
  }
  return "Protected by the secret key set on the server (LIP_SECRET_KEY). If that key changes, saved connections must be entered again.";
}
