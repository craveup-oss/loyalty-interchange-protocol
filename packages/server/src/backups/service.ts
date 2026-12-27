import { createReadStream } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { BackupError, createBackup, type CreateBackupOptions } from "./create.js";
import { readBackupFailure, writeBackupFailure } from "./failure-record.js";
import { backupRecord, listBackups, pruneBackups, type BackupRecord } from "./files.js";
import { backupLayout, type BackupLayout } from "./names.js";
import { lastNightlyRun, nextNightlyRun, processTimers, type BackupTimers } from "./schedule.js";
import { backupSettings, type BackupSettings } from "./settings.js";
import {
  describeBackups,
  unsupportedBackupStatus,
  type BackupFailure,
  type BackupStatus
} from "./status.js";

const CATCH_UP_DELAY_MS = 60_000;

export interface BackupServiceOptions {
  /** The store's own description of itself, as passed to Admin (`platform.store.status`). */
  storage: { driver: string; location: string; persistent: boolean };
  settings?: Partial<BackupSettings>;
  now?: () => Date;
  timers?: BackupTimers;
  /** How long after start a missed backup is made. */
  catchUpDelayMs?: number;
  copy?: CreateBackupOptions["copy"];
}

export interface BackupService {
  /** Starts the nightly schedule. Nothing runs before this is called. */
  start(): void;
  /** Stops the schedule and waits for a backup in progress. */
  stop(): Promise<void>;
  /** Resolves once no backup is in progress. */
  idle(): Promise<void>;
  /** Makes a backup now. While one is running, returns that one instead of starting another. */
  backupNow(): Promise<BackupRecord>;
  list(): BackupRecord[];
  /** Opens a backup for download. The name must be exactly one that `list` returned. */
  open(name: string): { record: BackupRecord; stream: Readable };
  status(): BackupStatus;
  settings(): BackupSettings;
  updateSettings(change: unknown): BackupSettings;
}

export function createBackupService(options: BackupServiceOptions): BackupService {
  const now = options.now ?? (() => new Date());
  const timers = options.timers ?? processTimers;
  const catchUpDelayMs = options.catchUpDelayMs ?? CATCH_UP_DELAY_MS;
  let settings = backupSettings(options.settings ?? {});
  const unsupported = (): BackupStatus | undefined => unsupportedBackupStatus(options.storage, settings);
  const layout: BackupLayout | undefined = unsupported() ? undefined : backupLayout(options.storage.location);

  let running: Promise<BackupRecord> | undefined;
  let unwrittenFailure: BackupFailure | undefined;
  let started = false;
  let timer: unknown;
  let nextRunAt: Date | undefined;

  const lastFailure = (target: BackupLayout): BackupFailure | undefined => {
    const written = readBackupFailure(target);
    if (!unwrittenFailure) return written;
    return written && written.at > unwrittenFailure.at ? written : unwrittenFailure;
  };

  const recordFailure = (target: BackupLayout, error: BackupError): void => {
    const failure = {
      at: now().toISOString(),
      reason: error.message,
      ...(error.detail ? { detail: error.detail } : {})
    };
    try {
      writeBackupFailure(target, failure);
      unwrittenFailure = undefined;
    } catch {
      // The folder itself cannot be written, so the failure is kept until the server stops.
      unwrittenFailure = failure;
    }
  };

  const backUp = async (target: BackupLayout): Promise<BackupRecord> => {
    try {
      const record = await createBackup(target, { now: now(), ...(options.copy ? { copy: options.copy } : {}) });
      pruneBackups(target, { retentionDays: settings.retention_days, now: now() });
      return record;
    } catch (error) {
      const failure = error instanceof BackupError ? error : new BackupError("The backup could not be made.", error);
      recordFailure(target, failure);
      throw failure;
    }
  };

  const backupNow = (): Promise<BackupRecord> => {
    if (!layout) return Promise.reject(new BackupError(unsupported()!.detail));
    running ??= backUp(layout).finally(() => { running = undefined; });
    return running;
  };

  const idle = async (): Promise<void> => {
    while (running) await running.catch(() => undefined);
  };

  const disarm = (): void => {
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
    nextRunAt = undefined;
  };

  const arm = (target: Date): void => {
    disarm();
    nextRunAt = target;
    timer = timers.set(() => {
      timer = undefined;
      // A timer can fire a little early; backing up then would repeat at the true time.
      if (now().getTime() < target.getTime()) return arm(target);
      nextRunAt = nextNightlyRun(now());
      void backupNow().catch(() => undefined).finally(() => {
        if (started && settings.nightly) arm(nextNightlyRun(now()));
      });
    }, Math.max(0, target.getTime() - now().getTime()));
  };

  const schedule = (): void => {
    disarm();
    if (!layout || !started || !settings.nightly) return;
    const since = lastNightlyRun(now()).toISOString();
    const missed = !listBackups(layout).some((backup) =>
      backup.verified && !backup.before_restore && backup.created_at >= since
    );
    arm(missed ? new Date(now().getTime() + catchUpDelayMs) : nextNightlyRun(now()));
  };

  return {
    start: () => {
      if (started) return;
      started = true;
      schedule();
    },
    stop: async () => {
      started = false;
      disarm();
      await idle();
    },
    idle,
    backupNow,
    list: () => (layout ? listBackups(layout) : []),
    open: (name) => {
      const record = layout && backupRecord(layout, name);
      if (!layout || !record) throw new BackupError("There is no backup with that name.");
      return { record, stream: createReadStream(join(layout.folder, record.name)) };
    },
    status: () => {
      if (!layout) return unsupported()!;
      const failure = lastFailure(layout);
      return describeBackups({
        backups: listBackups(layout),
        settings,
        now: now(),
        folder: layout.folder,
        ...(nextRunAt ? { nextRunAt } : {}),
        ...(failure ? { lastFailure: failure } : {})
      });
    },
    settings: () => ({ ...settings }),
    updateSettings: (change) => {
      settings = backupSettings(change, settings);
      schedule();
      return { ...settings };
    }
  };
}
