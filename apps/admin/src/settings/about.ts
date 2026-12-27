import { formatNumber } from "../format.js";
import type { SecretStorage } from "./types.js";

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
    ? `Version ${update.latest_version} is available. You have ${version}. ${checked}`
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
  return `On. At most once a day it sends an anonymous heartbeat to ${telemetry.endpoint_host ?? "the address set on the server"}: a random install number, the Node.js version, the database kind and the list of features. Nothing about guests, orders or your restaurant.${sent}`;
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
