import type { BackupRecord } from "./files.js";
import type { BackupSettings } from "./settings.js";

const DAY_MS = 86_400_000;
/** After this long without a backup, the status asks for a look. */
export const BACKUP_OVERDUE_DAYS = 3;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface BackupFailure {
  at: string;
  /** Plain words for the owner. */
  reason: string;
  /** The underlying message, for whoever looks after the server. */
  detail?: string;
}

export interface BackupStatus {
  /** False where OpenRegulars makes no backups itself: Postgres, or data kept in memory. */
  supported: boolean;
  state: "ok" | "waiting" | "needs_attention" | "off" | "external" | "unavailable";
  /** First line of a status display, such as "Nightly backup on · kept 14 days". */
  headline: string;
  /** Second line, such as "Last: today at 03:00". */
  detail: string;
  nightly: boolean;
  retention_days: number;
  last_success?: BackupRecord;
  last_failure?: BackupFailure;
  /** The newest backup is fine, but clearing out older ones failed. */
  cleanup_warning?: BackupFailure;
  next_run_at?: string;
  folder?: string;
  docs?: string;
}

const pad = (value: number): string => String(value).padStart(2, "0");
const startOfDay = (value: Date): number => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();

/** A moment in the server's own time, worded relative to today. */
function when(value: Date, now: Date): string {
  const time = `${pad(value.getHours())}:${pad(value.getMinutes())}`;
  const days = Math.round((startOfDay(now) - startOfDay(value)) / DAY_MS);
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `yesterday at ${time}`;
  if (days === -1) return `tomorrow at ${time}`;
  const year = value.getFullYear() === now.getFullYear() ? "" : `, ${value.getFullYear()}`;
  return `${MONTHS[value.getMonth()]} ${value.getDate()}${year} at ${time}`;
}

export function describeBackups(input: {
  /** The newest backup that can be relied on; see newestGoodBackup. */
  lastSuccess?: BackupRecord;
  settings: BackupSettings;
  now: Date;
  lastFailure?: BackupFailure;
  cleanupWarning?: BackupFailure;
  nextRunAt?: Date;
  folder?: string;
}): BackupStatus {
  const { settings, now } = input;
  const success = input.lastSuccess;
  const succeededAt = success ? new Date(success.created_at) : undefined;
  const failure = input.lastFailure;
  const failedSince = failure && (!success || failure.at > success.created_at) ? failure : undefined;
  const daysWithout = succeededAt ? Math.floor((now.getTime() - succeededAt.getTime()) / DAY_MS) : 0;
  const last = succeededAt ? `Last: ${when(succeededAt, now)}` : "No backup yet";

  let state: BackupStatus["state"] = "ok";
  let detail = last;
  if (!settings.nightly) {
    state = "off";
  } else if (failedSince) {
    state = "needs_attention";
    detail = `Last try failed ${when(new Date(failedSince.at), now)}: ${failedSince.reason} ` +
      (succeededAt ? `Last good backup: ${when(succeededAt, now)}` : "There is no backup yet");
  } else if (!succeededAt) {
    state = "waiting";
    if (input.nextRunAt) detail = `First backup: ${when(input.nextRunAt, now)}`;
  } else if (daysWithout >= BACKUP_OVERDUE_DAYS) {
    state = "needs_attention";
    detail = `No backup for ${daysWithout} days. ${last}`;
  }

  const kept = `${settings.retention_days} ${settings.retention_days === 1 ? "day" : "days"}`;
  return {
    supported: true,
    state,
    headline: settings.nightly ? `Nightly backup on · kept ${kept}` : "Nightly backup off",
    detail,
    nightly: settings.nightly,
    retention_days: settings.retention_days,
    ...(success ? { last_success: success } : {}),
    ...(failure ? { last_failure: failure } : {}),
    ...(input.cleanupWarning ? { cleanup_warning: input.cleanupWarning } : {}),
    ...(input.nextRunAt ? { next_run_at: input.nextRunAt.toISOString() } : {}),
    ...(input.folder ? { folder: input.folder } : {})
  };
}

/** Why this install has no in-app backups, or undefined when it has them. */
export function unsupportedBackupStatus(
  storage: { driver: string; persistent: boolean },
  settings: BackupSettings
): BackupStatus | undefined {
  if (storage.driver === "sqlite" && storage.persistent) return undefined;
  const common = { supported: false, nightly: false, retention_days: settings.retention_days };
  if (storage.driver === "sqlite") {
    return {
      ...common,
      state: "unavailable",
      headline: "Nothing to back up",
      detail: "This server keeps its data in memory only, so it is gone when the server stops."
    };
  }
  return {
    ...common,
    state: "external",
    headline: "Backups are handled by your database",
    detail: "OpenRegulars does not back up a Postgres database itself. Use your database provider's backups, and test a restore.",
    docs: "docs/postgres.md"
  };
}
