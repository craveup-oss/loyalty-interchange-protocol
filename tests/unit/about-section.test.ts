import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  dailyUpdateCheck,
  productVersion,
  sqliteDatabaseBytes,
  type AboutSettings
} from "@loyalty-interchange/server";
import { about, release } from "./about-fixtures.js";
import { MemoryStore } from "./settings-fixtures.js";

describe("product version", () => {
  it("is the version the release tooling stamps on every package", () => {
    const root = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };

    expect(productVersion()).toBe(root.version);
    expect(productVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
describe("About section", () => {
  it("shows what is installed and never claims to be the latest before a check", async () => {
    const { settings } = await about({
      databaseBytes: async () => 40_960,
      telemetry: () => ({ enabled: true, endpoint_host: "telemetry.example.test", last_sent_at: "2026-12-01T00:00:00.000Z" })
    });
    const view = (await settings.view()).sections["about"]!;

    expect(view.status).toEqual({ tone: "on", main: "OpenRegulars 0.3.2", quiet: "Not checked for updates yet" });
    expect(view.info).toEqual({
      version: "0.3.2",
      database: { driver: "sqlite", persistent: true, size_bytes: 40_960 },
      telemetry: { enabled: true, endpoint_host: "telemetry.example.test", last_sent_at: "2026-12-01T00:00:00.000Z" }
    });
    expect(JSON.stringify(view)).not.toMatch(/latest/i);
  });

  it("leaves the size out when it cannot be measured", async () => {
    const { settings } = await about({ databaseBytes: async () => { throw new Error("no access"); } });

    expect((await settings.sectionView("about")).info?.["database"]).toEqual({ driver: "sqlite", persistent: true });
  });

  it("lets the owner change the daily switch and nothing the server worked out", async () => {
    const { settings } = await about();

    expect(settings.read<AboutSettings>("about")).toEqual({ check_daily: true });
    expect((await settings.update("about", { values: { check_daily: false } })).section.values).toEqual({ check_daily: false });

    const planted = [
      { update_check: { checked_at: "2026-12-26T10:53:00.000Z", latest_version: "9.9.9", release_url: "https://elsewhere.example.test" } },
      { settings_opened_at: "2026-01-01T00:00:00.000Z" },
      { last_attempt_at: "2026-01-01T00:00:00.000Z" },
      { check_daily: "yes" },
      { dismissed_version: "https://elsewhere.example.test" },
      { anything_else: true }
    ];
    for (const values of planted) {
      await expect(settings.update("about", { values })).rejects.toMatchObject({ status: 422 });
    }
    expect(settings.read<AboutSettings>("about")).toEqual({ check_daily: false });
  });
  it("says a newer version exists and links to its notes", async () => {
    const { settings } = await about({ fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(release("v0.4.0")) });
    const { section } = await settings.run("about", "check-updates", {}, "owner-1");

    expect(section.status).toEqual({
      tone: "on",
      main: "OpenRegulars 0.3.2",
      quiet: "Version 0.4.0 is available"
    });
    expect(section.info?.["update"]).toMatchObject({
      latest_version: "0.4.0",
      release_url: "https://github.com/craveup-oss/openregulars/releases/tag/v0.4.0",
      newer: true
    });
  });

  it("judges a remembered check against the version running now", async () => {
    const store = new MemoryStore();
    const before = await about({ fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(release("v0.4.0")) }, store);
    await before.settings.run("about", "check-updates", {}, "owner-1");

    const upgraded = await about({ version: "0.4.0" }, store);

    expect((await upgraded.settings.sectionView("about")).status).toEqual({
      tone: "on",
      main: "OpenRegulars 0.4.0",
      quiet: "Up to date when last checked"
    });
  });

  it("does not claim anything when its own version is unknown", async () => {
    const { settings } = await about({
      version: "unknown",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(release("v0.4.0"))
    });
    const { section } = await settings.run("about", "check-updates", {}, "owner-1");

    expect(section.status).toEqual({
      tone: "on",
      main: "OpenRegulars (version unknown)",
      quiet: "The latest release is 0.4.0"
    });
    expect(section.info?.["update"]).not.toHaveProperty("newer");
  });
});

describe("what About tells every Admin page", () => {
  it("gives the version, and a notice only for a newer version the owner has not put off", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => release("v0.4.0"));
    let now = new Date("2026-12-26T10:53:00.000Z");
    const { settings } = await about({ fetchImpl, now: () => now });

    expect(settings.shell()).toEqual({ product_version: "0.3.2" });

    await settings.run("about", "check-updates", {}, "owner-1");
    expect(settings.shell()).toEqual({
      product_version: "0.3.2",
      update_notice: {
        latest_version: "0.4.0",
        release_url: "https://github.com/craveup-oss/openregulars/releases/tag/v0.4.0"
      }
    });

    await settings.update("about", { values: { dismissed_version: "0.4.0" } });
    expect(settings.shell()).toEqual({ product_version: "0.3.2" });
    expect((await settings.sectionView("about")).status.quiet).toBe("Version 0.4.0 is available");

    fetchImpl.mockImplementation(async () => release("v0.4.1"));
    now = new Date("2026-12-27T10:53:00.000Z");
    await settings.run("about", "check-updates", {}, "owner-1");
    expect(settings.shell()).toMatchObject({ update_notice: { latest_version: "0.4.1" } });
  });

  it("gives no notice when up to date or when its own version is unknown", async () => {
    const current = await about({ fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(release("v0.3.2")) });
    await current.settings.run("about", "check-updates", {}, "owner-1");
    expect(current.settings.shell()).toEqual({ product_version: "0.3.2" });

    const unknown = await about({ version: "unknown", fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(release("v0.4.0")) });
    await unknown.settings.run("about", "check-updates", {}, "owner-1");
    expect(unknown.settings.shell()).toEqual({ product_version: "unknown" });
  });
});
describe("update checks switched off by the server's operator", () => {
  const stored = {
    check_daily: true,
    settings_opened_at: "2026-12-01T00:00:00.000Z",
    update_check: {
      checked_at: "2026-12-20T10:00:00.000Z",
      latest_version: "0.4.0",
      release_url: "https://github.com/craveup-oss/openregulars/releases/tag/v0.4.0"
    }
  };
  async function seeded() {
    const store = new MemoryStore();
    await store.save({ version: 1, sections: { about: { values: stored, updated_at: "2026-12-20T10:00:00.000Z" } } });
    return store;
  }
  it("asks GitHub nothing: no daily check, and the button is refused in plain words", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => release("v0.4.0"));
    let now = new Date("2026-12-26T10:53:00.000Z");
    const { settings } = await about({ fetchImpl, now: () => now, updateChecks: false }, await seeded());

    for (const at of ["2026-12-26T10:53:00.000Z", "2026-12-27T10:53:00.000Z", "2026-12-28T10:53:00.000Z"]) {
      now = new Date(at);
      expect(await dailyUpdateCheck(settings, () => now)).toBe(false);
    }
    expect(settings.actionNames("about")).not.toContain("daily-check");
    await expect(settings.run("about", "check-updates", {}, "owner-1")).rejects.toMatchObject({
      status: 409,
      code: "update_check_off",
      message: "Update checks are switched off on this server."
    });

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("shows no newer-version notice and says checks are off", async () => {
    const { settings } = await about({ updateChecks: false }, await seeded());
    const view = await settings.sectionView("about");

    expect(settings.shell()).toEqual({ product_version: "0.3.2" });
    expect(view.status).toEqual({ tone: "on", main: "OpenRegulars 0.3.2", quiet: "Update checks are switched off" });
    expect(view.info).toMatchObject({ update_checks_off: true });
    expect(view.info).not.toHaveProperty("update");
  });

  it("leaves the owner's own choice alone, so allowing checks again restores it", async () => {
    const store = await seeded();
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("no requests in tests"));
    const off = await about({ updateChecks: false, fetchImpl }, store);
    await off.settings.sectionView("about");
    await dailyUpdateCheck(off.settings);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(store.current!.state.sections["about"]!.values).toEqual(stored);

    const on = await about({}, store);
    expect(on.settings.read<AboutSettings>("about").check_daily).toBe(true);
    expect(on.settings.shell()).toMatchObject({ update_notice: { latest_version: "0.4.0" } });
    expect((await on.settings.sectionView("about")).info).not.toHaveProperty("update_checks_off");
  });
});
describe("SQLite database size", () => {
  it("adds the write-ahead log to the database file", () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-db-size-"));
    try {
      const path = join(directory, "reference.db");
      writeFileSync(path, Buffer.alloc(4096));
      expect(sqliteDatabaseBytes(path)).toBe(4096);
      writeFileSync(`${path}-wal`, Buffer.alloc(1024));
      expect(sqliteDatabaseBytes(path)).toBe(5120);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("has no size for a database that is not a file", () => {
    expect(sqliteDatabaseBytes(":memory:")).toBeUndefined();
    expect(sqliteDatabaseBytes(join(tmpdir(), "lip-missing-database", "reference.db"))).toBeUndefined();
  });
});
