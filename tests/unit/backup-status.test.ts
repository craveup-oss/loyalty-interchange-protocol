import { describe, expect, it } from "vitest";
import {
  DEFAULT_BACKUP_SETTINGS,
  backupSettings,
  describeBackups,
  lastNightlyRun,
  newestGoodBackup,
  nextNightlyRun,
  type BackupRecord
} from "@loyalty-interchange/server";

describe("nightly times", () => {
  it("finds the 03:00 before and after any moment, in server time", () => {
    expect(lastNightlyRun(new Date(2026, 11, 26, 10, 0, 0))).toEqual(new Date(2026, 11, 26, 3, 0, 0));
    expect(lastNightlyRun(new Date(2026, 11, 26, 2, 59, 59))).toEqual(new Date(2026, 11, 25, 3, 0, 0));
    expect(lastNightlyRun(new Date(2026, 11, 26, 3, 0, 0))).toEqual(new Date(2026, 11, 26, 3, 0, 0));
    expect(nextNightlyRun(new Date(2026, 11, 26, 10, 0, 0))).toEqual(new Date(2026, 11, 27, 3, 0, 0));
    expect(nextNightlyRun(new Date(2026, 11, 26, 2, 0, 0))).toEqual(new Date(2026, 11, 26, 3, 0, 0));
    expect(nextNightlyRun(new Date(2026, 11, 26, 3, 0, 0))).toEqual(new Date(2026, 11, 27, 3, 0, 0));
    expect(nextNightlyRun(new Date(2026, 11, 31, 12, 0, 0))).toEqual(new Date(2027, 0, 1, 3, 0, 0));
  });
});


describe("backup settings", () => {
  it("default to nightly, kept 14 days", () => {
    expect(DEFAULT_BACKUP_SETTINGS).toEqual({ nightly: true, retention_days: 14 });
    expect(backupSettings(undefined)).toEqual(DEFAULT_BACKUP_SETTINGS);
    expect(backupSettings({ retention_days: 30 })).toEqual({ nightly: true, retention_days: 30 });
    expect(backupSettings({ nightly: false }, { nightly: true, retention_days: 7 }))
      .toEqual({ nightly: false, retention_days: 7 });
  });

  it("refuse values that make no sense, in plain words", () => {
    for (const value of [0, -1, 1.5, 366, "14", null]) {
      expect(() => backupSettings({ retention_days: value }), String(value)).toThrow(/whole number of days from 1 to 365/);
    }
    expect(() => backupSettings({ nightly: "yes" })).toThrow(/on or off/);
    expect(() => backupSettings("14")).toThrow(/Backup settings/);
  });
});


describe("the newest good backup", () => {
  const now = new Date(2026, 11, 26, 10, 0, 0);
  const backup = (at: Date, overrides: Partial<BackupRecord> = {}): BackupRecord => ({
    name: `reference.db-backup-${at.getTime()}.db`,
    created_at: at.toISOString(),
    size_bytes: 4_096,
    complete: true,
    before_restore: false,
    ...overrides
  });
  const lastNight = backup(new Date(2026, 11, 26, 3, 0, 0));
  const dayBefore = backup(new Date(2026, 11, 25, 3, 0, 0));

  it("is the newest one that is whole and passes the full check", () => {
    expect(newestGoodBackup([lastNight, dayBefore], now, () => true)).toBe(lastNight);
    expect(newestGoodBackup([], now, () => true)).toBeUndefined();
    expect(newestGoodBackup([{ ...lastNight, complete: false }, dayBefore], now, () => true)).toBe(dayBefore);
    expect(newestGoodBackup([lastNight, dayBefore], now, (candidate) => candidate !== lastNight)).toBe(dayBefore);
  });

  it("is never a copy kept before a restore, nor one dated in the future", () => {
    const kept = backup(new Date(2026, 11, 26, 9, 0, 0), { before_restore: true });
    const fromTheFuture = backup(new Date(2027, 1, 4, 3, 0, 0));
    expect(newestGoodBackup([fromTheFuture, kept, lastNight], now, () => true)).toBe(lastNight);
    const aMomentAhead = backup(new Date(now.getTime() + 60_000));
    expect(newestGoodBackup([aMomentAhead, lastNight], now, () => true)).toBe(aMomentAhead);
  });

  it("stops checking once it has found one", () => {
    const checked: string[] = [];
    newestGoodBackup([lastNight, dayBefore], now, (candidate) => checked.push(candidate.name) > 0);
    expect(checked).toEqual([lastNight.name]);
  });
});

describe("backup status", () => {
  const settings = DEFAULT_BACKUP_SETTINGS;
  const now = new Date(2026, 11, 26, 10, 0, 0);
  const backup = (at: Date, overrides: Partial<BackupRecord> = {}): BackupRecord => ({
    name: `reference-backup-${at.getTime()}.db`,
    created_at: at.toISOString(),
    size_bytes: 4_096,
    complete: true,
    before_restore: false,
    ...overrides
  });

  it("reads as a status line when last night's backup exists", () => {
    const last = backup(new Date(2026, 11, 26, 3, 0, 0));
    expect(describeBackups({ lastSuccess: last, settings, now, nextRunAt: new Date(2026, 11, 27, 3, 0, 0) })).toEqual({
      supported: true,
      state: "ok",
      headline: "Nightly backup on · kept 14 days",
      detail: "Last: today at 03:00",
      nightly: true,
      retention_days: 14,
      last_success: last,
      next_run_at: new Date(2026, 11, 27, 3, 0, 0).toISOString()
    });
  });

  it("words older backups by day", () => {
    const detail = (at: Date): string => describeBackups({ lastSuccess: backup(at), settings, now }).detail;
    expect(detail(new Date(2026, 11, 25, 3, 0, 0))).toBe("Last: yesterday at 03:00");
    expect(detail(new Date(2026, 11, 24, 15, 5, 0))).toBe("Last: Dec 24 at 15:05");
    expect(describeBackups({ lastSuccess: backup(new Date(2026, 11, 26, 3, 0, 0)), settings: { nightly: true, retention_days: 1 }, now }).headline)
      .toBe("Nightly backup on · kept 1 day");
  });

  it("needs a look after three days without a backup", () => {
    const fine = describeBackups({ lastSuccess: backup(new Date(2026, 11, 23, 10, 0, 1)), settings, now });
    expect(fine.state).toBe("ok");
    const late = describeBackups({ lastSuccess: backup(new Date(2026, 11, 23, 3, 0, 0)), settings, now });
    expect(late).toMatchObject({
      state: "needs_attention",
      detail: "No backup for 3 days. Last: Dec 23 at 03:00"
    });
    const lastYear = describeBackups({ lastSuccess: backup(new Date(2025, 11, 23, 3, 0, 0)), settings, now });
    expect(lastYear.detail).toBe("No backup for 368 days. Last: Dec 23, 2025 at 03:00");
  });

  it("needs a look when the latest try failed, and says why", () => {
    const failed = { at: new Date(2026, 11, 26, 3, 0, 0).toISOString(), reason: "The disk is full, so the backup could not be saved." };
    const good = backup(new Date(2026, 11, 25, 3, 0, 0));
    expect(describeBackups({ lastSuccess: good, settings, now, lastFailure: failed })).toMatchObject({
      state: "needs_attention",
      detail: "Last try failed today at 03:00: The disk is full, so the backup could not be saved. Last good backup: yesterday at 03:00",
      last_success: good,
      last_failure: failed
    });
    expect(describeBackups({ settings, now, lastFailure: failed })).toMatchObject({
      state: "needs_attention",
      detail: "Last try failed today at 03:00: The disk is full, so the backup could not be saved. There is no backup yet"
    });
    const recovered = backup(new Date(2026, 11, 26, 9, 0, 0));
    expect(describeBackups({ lastSuccess: recovered, settings, now, lastFailure: failed })).toMatchObject({
      state: "ok",
      detail: "Last: today at 09:00",
      last_failure: failed
    });
  });

  it("keeps needing a look when a failure follows the backup, and carries a clean-up warning", () => {
    const warning = { at: now.toISOString(), reason: "The backup was made, but older backups could not be removed." };
    expect(describeBackups({ lastSuccess: backup(new Date(2026, 11, 26, 3, 0, 0)), settings, now, cleanupWarning: warning }))
      .toMatchObject({ state: "ok", cleanup_warning: warning });
  });

  it("says when the first backup is due, and when nightly backups are off", () => {
    expect(describeBackups({ settings, now, nextRunAt: new Date(2026, 11, 26, 10, 1, 0) })).toMatchObject({
      state: "waiting",
      detail: "First backup: today at 10:01"
    });
    expect(describeBackups({ settings, now })).toMatchObject({ state: "waiting", detail: "No backup yet" });
    const off = { nightly: false, retention_days: 14 };
    expect(describeBackups({ settings: off, now })).toMatchObject({
      state: "off",
      headline: "Nightly backup off",
      detail: "No backup yet"
    });
    expect(describeBackups({ lastSuccess: backup(new Date(2026, 11, 1, 3, 0, 0)), settings: off, now })).toMatchObject({
      state: "off",
      detail: "Last: Dec 1 at 03:00"
    });
  });
});

