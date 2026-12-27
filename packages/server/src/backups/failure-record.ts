import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BackupLayout } from "./names.js";
import type { BackupFailure } from "./status.js";

const FILE_NAME = "last-failure.json";
const OWNER_ONLY = 0o600;

/**
 * The last failed backup is written beside the backups, not in the database:
 * it must survive a restart, and a restore must not bring back an old one.
 */
export function writeBackupFailure(layout: BackupLayout, failure: BackupFailure): void {
  const path = join(layout.folder, FILE_NAME);
  const draft = `${path}.${process.pid}.tmp`;
  writeFileSync(draft, `${JSON.stringify(failure, null, 2)}\n`, { mode: OWNER_ONLY });
  renameSync(draft, path);
}

export function readBackupFailure(layout: BackupLayout): BackupFailure | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(join(layout.folder, FILE_NAME), "utf8"));
  } catch {
    // No failure was recorded, or the record is unreadable and so says nothing.
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { at, reason, detail } = value as Record<string, unknown>;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at)) || typeof reason !== "string") return undefined;
  return { at, reason, ...(typeof detail === "string" ? { detail } : {}) };
}
