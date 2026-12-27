import { join, resolve } from "node:path";
import {
  backupLayout,
  backupSettings,
  createBackup,
  listBackups,
  pruneBackups,
  restoreBackup,
  type BackupLayout,
  type BackupRecord,
  type RestoreResult
} from "@loyalty-interchange/server";

export interface BackupCommandOptions {
  database?: string;
}

export interface BackupNowOptions extends BackupCommandOptions {
  /** Also remove backups older than this many days. Without it nothing is removed. */
  keepDays?: number;
}

type Environment = Record<string, string | undefined>;
type Output = (message: string) => void;

const pad = (value: number): string => String(value).padStart(2, "0");

function localTime(iso: string): string {
  const at = new Date(iso);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

function size(bytes: number): string {
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
}

function layoutFor(options: BackupCommandOptions, environment: Environment): BackupLayout {
  if (!options.database && environment["LIP_DATABASE_URL"]) {
    throw new Error(
      "This install keeps its data in Postgres. OpenRegulars does not back up or restore a Postgres database; " +
      "use your database provider's backups. See docs/postgres.md"
    );
  }
  return backupLayout(resolve(options.database ?? environment["LIP_DATABASE_PATH"] ?? ".lip/reference.db"));
}

export async function runBackupNow(
  options: BackupNowOptions,
  output: Output = console.log,
  environment: Environment = process.env
): Promise<BackupRecord> {
  const layout = layoutFor(options, environment);
  const keepDays = options.keepDays === undefined
    ? undefined
    : backupSettings({ retention_days: options.keepDays }).retention_days;
  const record = await createBackup(layout, { now: new Date() });
  output(`Backup made: ${join(layout.folder, record.name)} (${size(record.size_bytes)})`);
  output("It is on the same disk as the database. Copy it somewhere else to be safe if this machine is lost.");
  if (keepDays !== undefined) {
    const removed = pruneBackups(layout, { retentionDays: keepDays, now: new Date() });
    if (removed.length > 0) {
      output(`Removed ${removed.length} ${removed.length === 1 ? "backup" : "backups"} older than ${keepDays} days.`);
    }
  }
  return record;
}

function note(backup: BackupRecord): string {
  if (!backup.complete) return "  (incomplete: do not rely on this one)";
  return backup.before_restore ? "  (the database as it was before a restore)" : "";
}

export function runBackupList(
  options: BackupCommandOptions,
  output: Output = console.log,
  environment: Environment = process.env
): BackupRecord[] {
  const layout = layoutFor(options, environment);
  const backups = listBackups(layout);
  if (backups.length === 0) {
    output(`No backups yet in ${layout.folder}`);
    return backups;
  }
  output(`Backups of ${layout.databasePath} in ${layout.folder}:`);
  for (const backup of backups) {
    output(`  ${localTime(backup.created_at)}  ${size(backup.size_bytes)}  ${backup.name}${note(backup)}`);
  }
  return backups;
}

function previousDatabase(previous: RestoreResult["previous"]): string[] {
  if (previous.kept === "none") return ["There was no database here before."];
  if (previous.kept === "backup") {
    return [`The database as it was just before is kept at ${previous.path}. It is removed with the other old backups.`];
  }
  return [
    `The previous database could not be copied safely, so it was moved to ${previous.path}.`,
    "Delete it once you are sure you no longer need it. It still holds guest details."
  ];
}

export async function runBackupRestore(
  file: string,
  options: BackupCommandOptions,
  output: Output = console.log,
  environment: Environment = process.env
): Promise<RestoreResult> {
  const layout = layoutFor(options, environment);
  output(`Replacing the whole database at ${layout.databasePath} with ${resolve(file)}.`);
  output("Anything earned or redeemed after this backup was made will be gone.");
  const result = await restoreBackup({ databasePath: layout.databasePath, backupPath: file });
  const madeAt = result.backup_created_at ? `on ${localTime(result.backup_created_at)}` : "when that backup was made";
  output(`Restored. The database now holds what it held ${madeAt}.`);
  for (const line of previousDatabase(result.previous)) output(line);
  output("Guests erased after this backup was made are back in the database. Erase them again.");
  output("Start the server again when you are ready.");
  return result;
}
