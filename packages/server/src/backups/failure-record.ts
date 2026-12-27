import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BackupLayout } from "./names.js";
import type { BackupFailure } from "./status.js";

const OWNER_ONLY = 0o600;

/** Named after the database, so two databases in one folder keep separate records. */
const recordPath = (layout: BackupLayout): string => join(layout.folder, `${layout.databaseName}-last-failure.json`);

/**
 * The last failed backup is written beside the backups, not in the database:
 * it must survive a restart, and a restore must not bring back an old one.
 */
export function writeBackupFailure(layout: BackupLayout, failure: BackupFailure): void {
  const path = recordPath(layout);
  const draft = `${path}.${process.pid}.tmp`;
  writeFileSync(draft, `${JSON.stringify(failure, null, 2)}\n`, { mode: OWNER_ONLY });
  renameSync(draft, path);
}

export function readBackupFailure(layout: BackupLayout): BackupFailure | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(recordPath(layout), "utf8"));
  } catch {
    // No failure was recorded, or the record is unreadable and so says nothing.
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { at, reason, detail } = value as Record<string, unknown>;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at)) || typeof reason !== "string") return undefined;
  return { at, reason, ...(typeof detail === "string" ? { detail } : {}) };
}
