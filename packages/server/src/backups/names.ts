import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const MINUTE_MS = 60_000;
const BEFORE_RESTORE = "-before-restore";

/** Where one database's backups live, and the name they share. */
export interface BackupLayout {
  /** The database file itself, with any link resolved. */
  databasePath: string;
  folder: string;
  /** The database's full file name. Backup names start with it, so two databases in one folder never mix. */
  databaseName: string;
}

export function backupLayout(databasePath: string): BackupLayout {
  if (databasePath === ":memory:") {
    throw new Error("This server keeps its data in memory only, so there is nothing to back up");
  }
  const location = resolve(databasePath);
  const real = existsSync(location) ? realpathSync(location) : location;
  return { databasePath: real, folder: join(dirname(real), "backups"), databaseName: basename(real) };
}

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

/** Local date and time, then the offset from UTC, so the name is readable and exact. */
function stamp(time: number, offsetMinutes: number): string {
  const local = new Date(time + offsetMinutes * MINUTE_MS);
  const offset = Math.abs(offsetMinutes);
  return [
    `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`,
    `${pad(local.getUTCHours())}${pad(local.getUTCMinutes())}${pad(local.getUTCSeconds())}` +
      `${offsetMinutes < 0 ? "-" : "+"}${pad(Math.floor(offset / 60))}${pad(offset % 60)}`
  ].join("-");
}

function assemble(databaseName: string, stamped: string, beforeRestore: boolean, attempt: number): string {
  return `${databaseName}-backup-${stamped}${beforeRestore ? BEFORE_RESTORE : ""}${attempt > 1 ? `-${attempt}` : ""}.db`;
}

/** A moment as it appears in file names: server-local time to the second, with its UTC offset. */
export function fileNameStamp(at: Date): string {
  return stamp(Math.floor(at.getTime() / 1_000) * 1_000, -at.getTimezoneOffset());
}

export function backupFileName(
  layout: BackupLayout,
  at: Date,
  options: { beforeRestore?: boolean; attempt?: number } = {}
): string {
  return assemble(layout.databaseName, fileNameStamp(at), options.beforeRestore ?? false, options.attempt ?? 1);
}

const NAME_PATTERN =
  /^(.+)-backup-(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})([+-])(\d{2})(\d{2})(-before-restore)?(?:-([1-9]\d*))?\.db$/;

/**
 * Reads a backup's time from its name. Returns undefined for anything that is
 * not exactly a backup of this database, which is what keeps a name supplied
 * by a browser from reaching any other file.
 */
export function parseBackupFileName(
  layout: BackupLayout,
  name: string
): { createdAt: Date; beforeRestore: boolean } | undefined {
  const match = NAME_PATTERN.exec(name);
  if (!match || match[1] !== layout.databaseName) return undefined;
  const [year, month, day, hour, minute, second] = match.slice(2, 8).map(Number) as [
    number, number, number, number, number, number
  ];
  const offsetMinutes = (match[8] === "-" ? -1 : 1) * (Number(match[9]) * 60 + Number(match[10]));
  const time = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * MINUTE_MS;
  const beforeRestore = match[11] !== undefined;
  // Rebuilding the name rejects impossible dates such as month 13.
  if (assemble(layout.databaseName, stamp(time, offsetMinutes), beforeRestore, Number(match[12] ?? 1)) !== name) return undefined;
  return { createdAt: new Date(time), beforeRestore };
}
