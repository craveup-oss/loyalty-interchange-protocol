/** Nightly backups run at this hour on the server's own clock. */
export const NIGHTLY_HOUR = 3;

function nightlyRunOn(day: Date, dayOffset: number): Date {
  // Built from the calendar date, not by adding 24 hours, so clock changes cannot shift it.
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + dayOffset, NIGHTLY_HOUR, 0, 0, 0);
}

/** The most recent nightly time at or before this moment. */
export function lastNightlyRun(now: Date): Date {
  const today = nightlyRunOn(now, 0);
  return today.getTime() <= now.getTime() ? today : nightlyRunOn(now, -1);
}

/** The first nightly time after this moment. */
export function nextNightlyRun(now: Date): Date {
  const today = nightlyRunOn(now, 0);
  return today.getTime() > now.getTime() ? today : nightlyRunOn(now, 1);
}

export interface BackupTimers {
  set(run: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

/** Timers that never keep the server process alive on their own. */
export const processTimers: BackupTimers = {
  set: (run, delayMs) => setTimeout(run, delayMs).unref(),
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout)
};
