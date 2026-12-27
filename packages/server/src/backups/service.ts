import { createReadStream } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { createBackup, type CreateBackupOptions } from "./create.js";
import { BackupError } from "./errors.js";
import { readBackupFailure, writeBackupFailure } from "./failure-record.js";
import {
  backupRecord,
  listBackups,
  newestGoodBackup,
  pruneBackups,
  rememberedBackupCheck,
  type BackupRecord
} from "./files.js";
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
/**
 * No timer is asked to wait longer than this. Node runs a timer set for more
 * than about 24.8 days after one millisecond, which would spin; and waking at
 * least daily lets the schedule notice a clock that was changed.
 */
const LONGEST_WAIT_MS = 26 * 60 * 60_000;
const EARLY_WAKE_MS = 5_000;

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

  const isGood = layout ? rememberedBackupCheck(layout) : Object.assign(() => false, { trust: () => undefined });
  let running: Promise<BackupRecord> | undefined;
  let unwrittenFailure: BackupFailure | undefined;
  let cleanupWarning: BackupFailure | undefined;
  let started = false;
  let timer: unknown;
  let nextRunAt: Date | undefined;

  const lastFailure = (target: BackupLayout): BackupFailure | undefined => {
    const written = readBackupFailure(target);
    if (!unwrittenFailure) return written;
    return written && written.at > unwrittenFailure.at ? written : unwrittenFailure;
  };

  const failureAt = (error: BackupError): BackupFailure => ({
    at: now().toISOString(),
    reason: error.message,
    ...(error.detail ? { detail: error.detail } : {})
  });

  const recordFailure = (target: BackupLayout, error: BackupError): void => {
    const failure = failureAt(error);
    try {
      writeBackupFailure(target, failure);
      unwrittenFailure = undefined;
    } catch {
      // The folder itself cannot be written, so the failure is kept until the server stops.
      unwrittenFailure = failure;
    }
  };

  /** A backup that was made stays a success even when the tidying after it fails. */
  const clearOut = (target: BackupLayout): void => {
    try {
      pruneBackups(target, { retentionDays: settings.retention_days, now: now(), isGood });
      cleanupWarning = undefined;
    } catch (error) {
      cleanupWarning = failureAt(
        new BackupError("The backup was made, but older backups could not be removed.", error)
      );
    }
  };

  const backUp = async (target: BackupLayout): Promise<BackupRecord> => {
    let record: BackupRecord;
    try {
      record = await createBackup(target, { now: now(), ...(options.copy ? { copy: options.copy } : {}) });
    } catch (error) {
      const failure = error instanceof BackupError ? error : new BackupError("The backup could not be made.", error);
      recordFailure(target, failure);
      throw failure;
    }
    isGood.trust(record);
    clearOut(target);
    return record;
  };

  const backupNow = (): Promise<BackupRecord> => {
    if (!layout) return Promise.reject(new BackupError(unsupported()!.detail));
    running ??= backUp(layout).finally(() => { running = undefined; });
    return running;
  };

  const idle = async (): Promise<void> => {
    while (running) await running.catch(() => undefined);
  };

  const lastSuccess = (target: BackupLayout): BackupRecord | undefined =>
    newestGoodBackup(listBackups(target), now(), isGood);

  const disarm = (): void => {
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
    nextRunAt = undefined;
  };

  /** Plans the next run from the clock as it is now: a catch-up if last night's backup is missing. */
  const schedule = (): void => {
    disarm();
    if (!layout || !started || !settings.nightly) return;
    const last = lastSuccess(layout);
    const missed = !last || last.created_at < lastNightlyRun(now()).toISOString();
    arm(missed ? new Date(now().getTime() + catchUpDelayMs) : nextNightlyRun(now()));
  };

  const arm = (target: Date): void => {
    disarm();
    nextRunAt = target;
    const wait = Math.min(Math.max(0, target.getTime() - now().getTime()), LONGEST_WAIT_MS);
    timer = timers.set(() => {
      timer = undefined;
      const early = target.getTime() - now().getTime();
      // A timer can fire a moment early; backing up then would repeat at the true time.
      if (early > 0 && early <= EARLY_WAKE_MS) return arm(target);
      // Still far off: the clock was changed, so the old target means nothing. Plan again.
      if (early > 0) return schedule();
      nextRunAt = nextNightlyRun(now());
      void backupNow().catch(() => undefined).finally(() => {
        if (started && settings.nightly) arm(nextNightlyRun(now()));
      });
    }, wait);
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
      const success = lastSuccess(layout);
      const failure = lastFailure(layout);
      return describeBackups({
        settings,
        now: now(),
        folder: layout.folder,
        ...(success ? { lastSuccess: success } : {}),
        ...(failure ? { lastFailure: failure } : {}),
        ...(cleanupWarning ? { cleanupWarning } : {}),
        ...(nextRunAt ? { nextRunAt } : {})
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
