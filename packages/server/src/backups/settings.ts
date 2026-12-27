export interface BackupSettings {
  nightly: boolean;
  retention_days: number;
}

export const DEFAULT_BACKUP_SETTINGS: BackupSettings = Object.freeze({ nightly: true, retention_days: 14 });

const MAX_RETENTION_DAYS = 365;

/** Applies a change to the settings, refusing anything that is not a sensible value. */
export function backupSettings(
  change: unknown,
  current: BackupSettings = DEFAULT_BACKUP_SETTINGS
): BackupSettings {
  if (change === undefined) return { ...current };
  if (typeof change !== "object" || change === null || Array.isArray(change)) {
    throw new Error("Backup settings must say whether nightly backups are on and how many days to keep them");
  }
  const { nightly = current.nightly, retention_days: days = current.retention_days } = change as Record<string, unknown>;
  if (typeof nightly !== "boolean") throw new Error("Nightly backups must be either on or off");
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_RETENTION_DAYS) {
    throw new Error(`Backups must be kept for a whole number of days from 1 to ${MAX_RETENTION_DAYS}`);
  }
  return { nightly, retention_days: days };
}
