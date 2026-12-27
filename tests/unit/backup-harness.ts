import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { SqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import {
  backupLayout,
  createBackupService,
  type BackupLayout,
  type BackupService,
  type BackupTimers
} from "@loyalty-interchange/server";

export const MINUTE_MS = 60_000;

interface Timer {
  run: () => void;
  at: number;
  delayMs: number;
  cancelled: boolean;
}

/** A temporary database, a clock the test moves, and timers the test fires. */
export interface BackupHarness {
  directory: string;
  databasePath: string;
  layout: BackupLayout;
  clock: Date;
  pending: Timer[];
  service(options?: Partial<Parameters<typeof createBackupService>[0]>): BackupService;
  /** Moves the clock to the next live timer and runs it, then lets the backup settle. */
  fireNextTimer(service: BackupService): Promise<Date>;
  liveTimers(): number[];
}

export function useBackupHarness(): BackupHarness {
  let services: BackupService[] = [];
  const harness = {
    pending: [] as Timer[],
    liveTimers: () => harness.pending.filter((timer) => !timer.cancelled).map((timer) => timer.at)
  } as BackupHarness;

  const timers: BackupTimers = {
    set: (run, delayMs) => {
      const timer = { run, at: harness.clock.getTime() + delayMs, delayMs, cancelled: false };
      harness.pending.push(timer);
      return timer;
    },
    clear: (handle) => { (handle as Timer).cancelled = true; }
  };

  harness.service = (options = {}) => {
    const created = createBackupService({
      storage: { driver: "sqlite", location: harness.databasePath, persistent: true },
      now: () => harness.clock,
      timers,
      ...options
    });
    services.push(created);
    return created;
  };

  harness.fireNextTimer = async (service) => {
    const next = harness.pending.filter((timer) => !timer.cancelled).sort((left, right) => left.at - right.at)[0];
    if (!next) throw new Error("No timer is waiting");
    next.cancelled = true;
    harness.clock = new Date(Math.max(harness.clock.getTime(), next.at));
    next.run();
    await service.idle();
    return harness.clock;
  };

  beforeEach(() => {
    harness.directory = mkdtempSync(join(tmpdir(), "lip-backup-service-"));
    harness.databasePath = join(harness.directory, "reference.db");
    const store = new SqliteStateStore<string>({ path: harness.databasePath, key: "seed" });
    store.save("first");
    store.close();
    harness.layout = backupLayout(harness.databasePath);
    harness.clock = new Date(2026, 11, 26, 10, 0, 0);
    harness.pending = [];
    services = [];
  });
  afterEach(async () => {
    await Promise.all(services.map((created) => created.stop()));
    rmSync(harness.directory, { recursive: true, force: true });
  });
  return harness;
}
