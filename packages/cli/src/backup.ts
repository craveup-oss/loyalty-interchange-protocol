import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  BackupError,
  backupLayout,
  backupSettings,
  createBackup,
  describeRestore,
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

export interface BackupRestoreOptions extends BackupCommandOptions {
  /** Replace without asking. Needed where there is no terminal to ask in. */
  yes?: boolean;
  /** Restore even though no database exists at the path yet. */
  newDatabase?: boolean;
}

/** Where a restore asks its question. */
export interface Terminal {
  interactive(): boolean;
  ask(question: string): Promise<string>;
}

type Environment = Record<string, string | undefined>;
type Output = (message: string) => void;
const CONFIRMATION = "restore";

export function terminalFor(
  input: NodeJS.ReadableStream & { isTTY?: boolean },
  output: NodeJS.WritableStream & { isTTY?: boolean }
): Terminal {
  return {
    interactive: () => Boolean(input.isTTY && output.isTTY),
    ask: async (question) => {
      const prompt = createInterface({ input, output });
      try {
        return await prompt.question(question);
      } finally {
        prompt.close();
      }
    }
  };
}

const pad = (value: number): string => String(value).padStart(2, "0");

function localTime(iso: string): string {
  const at = new Date(iso);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

function size(bytes: number): string {
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
}

/** The plain reason first, then the underlying message for whoever looks after the server. */
function withDetail(error: unknown): unknown {
  if (!(error instanceof BackupError) || !error.detail) return error;
  return new Error(`${error.message}\n       Technical detail: ${error.detail}`, { cause: error });
}

function layoutFor(options: BackupCommandOptions, environment: Environment): BackupLayout {
  if (!options.database && environment["LIP_DATABASE_URL"]) {
    throw new Error(
      "This install keeps its data in Postgres. OpenRegulars does not back up or restore a Postgres database; " +
      "use your database provider's backups. See docs/postgres.md. To work on a SQLite file anyway, name it with --database"
    );
  }
  return backupLayout(resolve(options.database ?? environment["LIP_DATABASE_PATH"] ?? ".lip/reference.db"));
}

function clearOut(layout: BackupLayout, keepDays: number, output: Output): void {
  try {
    const removed = pruneBackups(layout, { retentionDays: keepDays, now: new Date() });
    if (removed.length > 0) {
      output(`Removed ${removed.length} ${removed.length === 1 ? "backup" : "backups"} older than ${keepDays} days.`);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    output(`The backup is safe, but older backups could not be removed (${detail}).`);
  }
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
  const record = await createBackup(layout, { now: new Date() }).catch((error: unknown) => { throw withDetail(error); });
  output(`Backup made: ${join(layout.folder, record.name)} (${size(record.size_bytes)})`);
  output("It is on the same disk as the database. Copy it somewhere else to be safe if this machine is lost.");
  if (keepDays !== undefined) clearOut(layout, keepDays, output);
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

function previousDatabase({ previous, stale_files: stale }: RestoreResult): string[] {
  if (previous.kept === "set_aside") {
    return [
      `The previous database could not be copied safely, so it was kept as ${previous.path}.`,
      "Delete it once you are sure you no longer need it. It still holds guest details."
    ];
  }
  const lines = [previous.kept === "backup"
    ? `The database as it was just before is kept at ${previous.path}. It is removed with the other old backups.`
    : "There was no database here before."];
  if (stale.length === 0) return lines;
  return [
    ...lines,
    `Files that an earlier database left beside it were kept as ${stale.join(", ")}.`,
    "Delete them once you are sure you no longer need them. They may hold guest details."
  ];
}

async function confirm(options: BackupRestoreOptions, terminal: Terminal): Promise<void> {
  if (options.yes) return;
  if (!terminal.interactive()) {
    throw new Error("There is no terminal to confirm in. Nothing was changed. To restore from a script, add --yes");
  }
  const answer = await terminal.ask(`Type ${CONFIRMATION} to go ahead: `).catch((error: unknown) => {
    throw new Error("No answer was given. Nothing was changed.", { cause: error });
  });
  if (answer.trim().toLowerCase() !== CONFIRMATION) throw new Error("Nothing was changed.");
}

export async function runBackupRestore(
  file: string,
  options: BackupRestoreOptions,
  output: Output = console.log,
  environment: Environment = process.env,
  terminal: Terminal = terminalFor(process.stdin, process.stdout)
): Promise<RestoreResult> {
  const layout = layoutFor(options, environment);
  const request = {
    databasePath: layout.databasePath,
    backupPath: file,
    ...(options.newDatabase ? { allowNewDatabase: true } : {})
  };
  try {
    const plan = describeRestore(request);
    const made = plan.backup_created_at
      ? `made ${localTime(plan.backup_created_at)}`
      : `last changed ${localTime(plan.backup_modified_at)}`;
    output(plan.replaces_existing
      ? `This replaces the whole database at ${plan.database}`
      : `This starts a new database at ${plan.database}`);
    output(`with the backup ${plan.backup}, ${made}.`);
    output("Anything earned or redeemed after this backup was made will be gone.");
    await confirm(options, terminal);
    const result = await restoreBackup(request);
    const heldAt = result.backup_created_at ? `on ${localTime(result.backup_created_at)}` : "when that backup was made";
    output(`Restored. The database now holds what it held ${heldAt}.`);
    for (const line of previousDatabase(result)) output(line);
    output("Guests erased after this backup was made are back in the database. Erase them again.");
    output("Start the server again when you are ready.");
    return result;
  } catch (error) {
    throw withDetail(error);
  }
}
