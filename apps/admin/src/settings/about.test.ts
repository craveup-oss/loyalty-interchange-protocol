import { describe, expect, it } from "vitest";
import {
  UPDATE_CHECKS_OFF_NOTE,
  aboutNote,
  aboutStatus,
  checkedLabel,
  dailyCheckSentence,
  databaseLine,
  firstCheckWaits,
  formatBytes,
  needsOpeningRecorded,
  secretKeyLine,
  sidebarFooter,
  signInLine,
  telemetryLine,
  updateSentence,
  usageReportsNote,
  versionName
} from "./about.js";
import type { SectionView, SettingsView } from "./types.js";

const now = new Date(2026, 11, 26, 18, 0);
const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute).toISOString();

describe("About wording", () => {
  it("never says the latest before a check has succeeded", () => {
    expect(updateSentence("0.3.2", undefined, now)).toBe("Not checked for updates yet.");
  });

  it("says you have the latest, and when that was checked", () => {
    expect(updateSentence("0.3.2", {
      checked_at: at(26, 10, 53),
      latest_version: "0.3.2",
      release_url: "https://example.test/notes",
      newer: false
    }, now)).toBe("You have 0.3.2, the latest. Checked today at 10:53 AM.");
  });

  it("says a newer version exists", () => {
    expect(updateSentence("0.3.2", {
      checked_at: at(25, 9, 5),
      latest_version: "0.4.0",
      release_url: "https://example.test/notes",
      newer: true
    }, now)).toBe("Version 0.4.0 is out. You have 0.3.2. Checked yesterday at 9:05 AM.");
  });

  it("only reports the latest release when the two cannot be compared", () => {
    expect(updateSentence("unknown", {
      checked_at: at(20, 14, 30),
      latest_version: "0.4.0",
      release_url: "https://example.test/notes"
    }, now)).toBe("The latest release is 0.4.0. Checked Dec 20 at 2:30 PM.");
  });

  it("names the day a check happened", () => {
    expect(checkedLabel(at(26, 0, 1), now)).toBe("today at 12:01 AM");
    expect(checkedLabel(at(25, 23, 59), now)).toBe("yesterday at 11:59 PM");
    expect(checkedLabel(at(24, 12, 0), now)).toBe("Dec 24 at 12:00 PM");
  });

  it("describes the database in plain words", () => {
    expect(databaseLine({ driver: "sqlite", persistent: true, size_bytes: 40_960 }))
      .toBe("SQLite, a file on this server. 40 KB.");
    expect(databaseLine({ driver: "sqlite", persistent: false }))
      .toBe("Kept in memory only. Everything is erased when the server stops.");
    expect(databaseLine({ driver: "postgres", persistent: true, size_bytes: 12_582_912 }))
      .toBe("Postgres. 12 MB.");
    expect(databaseLine({ driver: "postgres", persistent: true })).toBe("Postgres.");
    expect(databaseLine({ driver: "other", persistent: true })).toBe("other.");
    expect(databaseLine(undefined)).toBe("Not known.");
  });

  it("writes sizes the way people say them", () => {
    expect(formatBytes(0)).toBe("0 KB");
    expect(formatBytes(900)).toBe("1 KB");
    expect(formatBytes(1_048_576)).toBe("1 MB");
    expect(formatBytes(1_610_612_736)).toBe("1.5 GB");
  });

  it("explains how people sign in", () => {
    expect(signInLine(true, 0)).toBe(
      "This computer signs in by itself with the built-in local key. Set your own key before putting OpenRegulars on the internet."
    );
    expect(signInLine(false, 0)).toBe("With the Admin key set on the server.");
    expect(signInLine(false, 1)).toBe("With the Admin key set on the server. 1 other key is in use.");
    expect(signInLine(false, 3)).toBe("With the Admin key set on the server. 3 other keys are in use.");
    expect(signInLine(undefined, 2)).toBe("With an Admin key. 2 other keys are in use.");
  });

  it("says honestly whether usage reports are sent", () => {
    expect(telemetryLine({ enabled: false })).toBe("Off. OpenRegulars sends no usage reports.");
    expect(telemetryLine({ enabled: true, endpoint_host: "telemetry.example.test" })).toBe(
      "On. At most once a day this server sends an anonymous report to telemetry.example.test: a random install number, the Node.js version, the database kind and the list of features. Nothing about guests, orders or your restaurant."
    );
    expect(telemetryLine({
      enabled: true,
      endpoint_host: "telemetry.example.test",
      last_sent_at: new Date(2026, 11, 1, 9, 0).toISOString()
    })).toMatch(/your restaurant\. Last sent Dec 1, 9:00 AM\.$/);
    expect(telemetryLine(undefined)).toBe("Not known.");
  });

  it("says where the key that protects saved passwords lives", () => {
    expect(secretKeyLine({ available: true, source: "key_file" })).toBe(
      "Protected by a key file kept next to the database. Back it up with the database: without it, saved connections must be entered again."
    );
    expect(secretKeyLine({ available: true, source: "environment" })).toBe(
      "Protected by the secret key set on the server (LIP_SECRET_KEY). If that key changes, saved connections must be entered again."
    );
    expect(secretKeyLine({ available: true, source: "memory" })).toBe(
      "Protected by a key that lasts only until the server stops, like the rest of this in-memory database."
    );
    expect(secretKeyLine({ available: false, source: "missing", message: "Set LIP_SECRET_KEY." })).toBe("Set LIP_SECRET_KEY.");
    expect(secretKeyLine({ available: false, source: "missing" })).toBe("Passwords and keys cannot be saved on this server yet.");
  });

  it("says why the usage reports switch cannot be changed here", () => {
    expect(usageReportsNote({ enabled: false })).toBe(
      "This is decided where the server is set up, so it cannot be changed here. It stays off unless whoever runs the server sets LIP_TELEMETRY_ENABLED and LIP_TELEMETRY_ENDPOINT."
    );
    expect(usageReportsNote({ enabled: true, endpoint_host: "telemetry.example.test" })).toBe(
      "This is decided where the server is set up, so it cannot be changed here. Whoever runs the server can switch it off with LIP_TELEMETRY_ENABLED."
    );
  });
});

const section = (values: Record<string, unknown>, info: Record<string, unknown> = {}): SectionView => ({
  values,
  secrets: {},
  status: { tone: "on", main: "OpenRegulars 0.3.2", quiet: "Not checked for updates yet" },
  info: { version: "0.3.2", ...info }
});

describe("About on the overview and in the list", () => {
  const check = (newer: boolean | undefined) => ({
    checked_at: at(26, 3, 0),
    latest_version: newer === false ? "0.3.2" : "0.4.0",
    release_url: "https://example.test/notes",
    ...(newer === undefined ? {} : { newer })
  });

  it("says when it last checked, in this browser's own time", () => {
    expect(aboutStatus(section({ check_daily: true }, { update: check(false) }), now)).toEqual({
      tone: "on",
      main: "OpenRegulars 0.3.2",
      quiet: "Up to date. Last checked today at 3:00 AM"
    });
  });

  it("mentions a newer version quietly, never as something wrong", () => {
    expect(aboutStatus(section({ check_daily: true }, { update: check(true) }), now)).toEqual({
      tone: "on",
      main: "OpenRegulars 0.3.2",
      quiet: "Version 0.4.0 is out"
    });
    expect(aboutStatus(section({ check_daily: true }, { update: check(undefined) }), now).quiet)
      .toBe("The latest release is 0.4.0");
  });

  it("says whether it checks by itself before the first check", () => {
    expect(aboutStatus(section({ check_daily: true }), now).quiet).toBe("Checks for updates daily");
    expect(aboutStatus(section({ check_daily: false }), now).quiet).toBe("Not checking for updates");
  });

  it("says so when whoever runs the server switched update checks off", () => {
    const off = section({ check_daily: true }, { update_checks_off: true });

    expect(aboutStatus(off, now).quiet).toBe("Update checks are switched off");
    expect(firstCheckWaits({ check_daily: true }, now, true)).toBe(false);
    expect(UPDATE_CHECKS_OFF_NOTE).toBe(
      "Whoever runs this server switched update checks off (LIP_UPDATE_CHECK), so it asks GitHub nothing and this cannot be changed here."
    );
  });

  it("shows the version as the short note", () => {
    expect(aboutNote(section({}))).toBe("v0.3.2");
    expect(aboutNote(section({}, { version: "unknown" }))).toBe("Version unknown");
  });
});

describe("the first automatic check", () => {
  const opened = at(26, 12, 0);

  it("waits a day after Settings is first opened, and About says so until then", () => {
    expect(firstCheckWaits({ check_daily: true }, now)).toBe(true);
    expect(firstCheckWaits({ check_daily: true, settings_opened_at: opened }, new Date(2026, 11, 27, 11, 59))).toBe(true);
    expect(firstCheckWaits({ check_daily: true, settings_opened_at: opened }, new Date(2026, 11, 27, 12, 0))).toBe(false);
  });

  it("promises no more than at most one check a day, and mentions the wait only while it lasts", () => {
    expect(dailyCheckSentence(false)).toBe(
      "At most once a day, and only while OpenRegulars is being used, this server asks GitHub for the latest release. It sends nothing about you, your guests or this server."
    );
    expect(dailyCheckSentence(true)).toContain("The first check waits until a day after Settings was first opened");
    expect(versionName("0.3.2")).toBe("OpenRegulars 0.3.2");
    expect(versionName("unknown")).toBe("OpenRegulars (version unknown)");
    expect(versionName(undefined)).toBe("OpenRegulars (version unknown)");
  });

  it("has nothing to wait for when the daily check is off", () => {
    expect(firstCheckWaits({ check_daily: false }, now)).toBe(false);
  });

  it("is recorded once, by someone who may change settings", () => {
    const view = (canEdit: boolean, values: Record<string, unknown>): SettingsView => ({
      revision: 0,
      can_edit: canEdit,
      secret_storage: { available: true, source: "key_file" },
      sections: { about: section(values) }
    });

    expect(needsOpeningRecorded(view(true, { check_daily: true }))).toBe(true);
    expect(needsOpeningRecorded(view(false, { check_daily: true }))).toBe(false);
    expect(needsOpeningRecorded(view(true, { check_daily: true, settings_opened_at: opened }))).toBe(false);
    expect(needsOpeningRecorded({ ...view(true, {}), sections: {} })).toBe(false);
  });
});

describe("sidebar footer", () => {
  it("names the version of a self-hosted server", () => {
    expect(sidebarFooter("0.3.2")).toBe("Self-hosted · v0.3.2");
  });

  it("never prints a version it does not know", () => {
    expect(sidebarFooter("unknown")).toBe("Self-hosted");
  });

  it("keeps the old words where the server says nothing about a version", () => {
    expect(sidebarFooter(undefined)).toBe("Local workspace");
  });
});
