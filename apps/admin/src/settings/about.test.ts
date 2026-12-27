import { describe, expect, it } from "vitest";
import {
  checkedLabel,
  databaseLine,
  formatBytes,
  secretKeyLine,
  signInLine,
  telemetryLine,
  updateSentence
} from "./about.js";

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
    }, now)).toBe("Version 0.4.0 is available. You have 0.3.2. Checked yesterday at 9:05 AM.");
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
      "On. At most once a day it sends an anonymous heartbeat to telemetry.example.test: a random install number, the Node.js version, the database kind and the list of features. Nothing about guests, orders or your restaurant."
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
});
