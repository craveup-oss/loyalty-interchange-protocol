import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { StateRevisionConflictError, type AsyncStateStore, type VersionedState } from "@loyalty-interchange/storage";
import {
  SecretBox,
  SettingsService,
  aboutSection,
  dailyUpdateCheck,
  isNewerVersion,
  productVersion,
  resolveUpdateCheck,
  sqliteDatabaseBytes,
  type AboutSectionOptions,
  type AboutSettings,
  type SettingsState
} from "@loyalty-interchange/server";

class MemoryStore implements AsyncStateStore<SettingsState> {
  public current: VersionedState<SettingsState> | null = null;
  public async load(): Promise<VersionedState<SettingsState> | null> {
    return this.current ? structuredClone(this.current) : null;
  }
  public async save(state: SettingsState, expectedRevision?: number): Promise<number> {
    const actual = this.current?.revision ?? 0;
    if (expectedRevision !== undefined && expectedRevision !== actual) {
      throw new StateRevisionConflictError(expectedRevision, actual);
    }
    this.current = { state: structuredClone(state), revision: actual + 1 };
    return actual + 1;
  }
  public async clear(): Promise<void> { this.current = null; }
  public async close(): Promise<void> { return; }
}

const release = (tag: string): Response =>
  new Response(JSON.stringify({ tag_name: tag, html_url: "https://elsewhere.example.test/notes" }), { status: 200 });

async function about(options: Partial<AboutSectionOptions> = {}, store = new MemoryStore()) {
  const settings = await SettingsService.create({
    store,
    secrets: new SecretBox({ source: { kind: "memory", key: "example-master-key-for-unit-tests-0001" }, scope: "test" }),
    sections: [aboutSection({
      version: "0.3.2",
      storage: { driver: "sqlite", persistent: true },
      telemetry: () => ({ enabled: false }),
      ...options
    })]
  });
  return { settings, store };
}

describe("product version", () => {
  it("is the version the release tooling stamps on every package", () => {
    const root = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };

    expect(productVersion()).toBe(root.version);
    expect(productVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("version comparison", () => {
  it("knows a newer release from an older or equal one", () => {
    expect(isNewerVersion("0.4.0", "0.3.2")).toBe(true);
    expect(isNewerVersion("0.3.10", "0.3.9")).toBe(true);
    expect(isNewerVersion("1.0.0", "0.9.9")).toBe(true);
    expect(isNewerVersion("0.3.2", "0.3.2")).toBe(false);
    expect(isNewerVersion("0.3.1", "0.3.2")).toBe(false);
    expect(isNewerVersion("0.2.9", "0.3.0")).toBe(false);
  });

  it("treats a release as newer than its own pre-release", () => {
    expect(isNewerVersion("0.4.0", "0.4.0-beta.1")).toBe(true);
    expect(isNewerVersion("0.4.0", "0.4.1-beta.1")).toBe(false);
  });

  it("does not guess when a version cannot be read", () => {
    expect(isNewerVersion("0.4.0", "unknown")).toBeUndefined();
    expect(isNewerVersion("latest", "0.3.2")).toBeUndefined();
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
    expect((await settings.update("about", { values: { check_daily: false } })).values).toEqual({ check_daily: false });

    const planted = [
      { update_check: { checked_at: "2026-12-26T10:53:00.000Z", latest_version: "9.9.9", release_url: "https://elsewhere.example.test" } },
      { settings_opened_at: "2026-01-01T00:00:00.000Z" },
      { daily_attempt_on: "2026-01-01" },
      { check_daily: "yes" },
      { dismissed_version: "https://elsewhere.example.test" },
      { anything_else: true }
    ];
    for (const values of planted) {
      await expect(settings.update("about", { values })).rejects.toMatchObject({ status: 422 });
    }
    expect(settings.read<AboutSettings>("about")).toEqual({ check_daily: false });
  });

  it("asks GitHub once when the button is pressed, and sends nothing about this install", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(release("v0.3.2"));
    const { settings, store } = await about({ fetchImpl, now: () => new Date("2026-12-26T10:53:00.000Z") });

    await settings.view();
    expect(fetchImpl).not.toHaveBeenCalled();

    const outcome = await settings.run("about", "check-updates", {}, "owner-1");

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.github.com/repos/craveup-oss/openregulars/releases/latest");
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toEqual({ accept: "application/vnd.github+json", "user-agent": "openregulars-update-check" });
    expect(outcome.section.status).toEqual({
      tone: "on",
      main: "OpenRegulars 0.3.2",
      quiet: "Up to date when last checked"
    });
    expect(outcome.section.info?.["update"]).toEqual({
      checked_at: "2026-12-26T10:53:00.000Z",
      latest_version: "0.3.2",
      release_url: "https://github.com/craveup-oss/openregulars/releases/tag/v0.3.2",
      newer: false
    });
    expect(store.current!.state.sections["about"]!.values).toEqual({
      check_daily: true,
      update_check: {
        checked_at: "2026-12-26T10:53:00.000Z",
        latest_version: "0.3.2",
        release_url: "https://github.com/craveup-oss/openregulars/releases/tag/v0.3.2"
      }
    });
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

  it("keeps the last good answer when a check fails", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(release("v0.3.2"));
    let now = new Date("2026-12-26T10:53:00.000Z");
    const { settings } = await about({ fetchImpl, now: () => now });
    await settings.run("about", "check-updates", {}, "owner-1");
    now = new Date("2026-12-27T09:00:00.000Z");

    const failures: Array<() => Promise<Response>> = [
      async () => { throw new TypeError("fetch failed"); },
      async () => new Response("rate limited", { status: 403 }),
      async () => new Response("not json", { status: 200 }),
      async () => new Response(JSON.stringify({ tag_name: "nightly" }), { status: 200 }),
      async () => new Response(JSON.stringify(["v9.9.9"]), { status: 200 })
    ];
    for (const failure of failures) {
      fetchImpl.mockImplementationOnce(failure);
      await expect(settings.run("about", "check-updates", {}, "owner-1")).rejects.toMatchObject({
        status: 502,
        code: "update_check_failed"
      });
    }

    expect((await settings.sectionView("about")).info?.["update"]).toMatchObject({
      checked_at: "2026-12-26T10:53:00.000Z",
      latest_version: "0.3.2"
    });
  });

  it("does not ask GitHub again within a minute of a good answer", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => release("v0.3.2"));
    let now = new Date("2026-12-26T10:53:00.000Z");
    const { settings } = await about({ fetchImpl, now: () => now });

    await settings.run("about", "check-updates", {}, "owner-1");
    now = new Date("2026-12-26T10:53:30.000Z");
    await settings.run("about", "check-updates", {}, "owner-1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now = new Date("2026-12-26T10:54:01.000Z");
    await settings.run("about", "check-updates", {}, "owner-1");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("automatic update check", () => {
  const DAY_ONE = "2026-12-26T10:53:00.000Z";
  const DAY_TWO = "2026-12-27T11:00:00.000Z";
  const DAY_THREE = "2026-12-28T11:00:00.000Z";

  async function daily(tag = "v0.3.2", store = new MemoryStore()) {
    const clock = { now: new Date(DAY_ONE) };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => release(tag));
    const { settings } = await about({ fetchImpl, now: () => clock.now }, store);
    const use = (): Promise<boolean> => dailyUpdateCheck(settings, () => clock.now);
    return { clock, fetchImpl, settings, store, use };
  }

  it("never asks GitHub before someone who can change settings has opened Settings", async () => {
    const { clock, fetchImpl, settings, use } = await daily();

    for (const at of [DAY_ONE, DAY_TWO, DAY_THREE]) {
      clock.now = new Date(at);
      await settings.view();
      expect(await use()).toBe(false);
    }

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("waits a full day after Settings was first opened, then asks once a day", async () => {
    const { clock, fetchImpl, settings, use } = await daily();

    await settings.run("about", "opened", {}, "owner-1");
    await Promise.all([use(), use(), use()]);
    clock.now = new Date("2026-12-27T10:52:00.000Z");
    expect(await use()).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(settings.read<AboutSettings>("about")).toEqual({ check_daily: true, settings_opened_at: DAY_ONE });

    clock.now = new Date(DAY_TWO);
    expect(await Promise.all([use(), use(), use()])).toEqual([true, false, false]);
    clock.now = new Date("2026-12-27T23:59:00.000Z");
    expect(await use()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://api.github.com/repos/craveup-oss/openregulars/releases/latest");
    expect(fetchImpl.mock.calls[0]![1]?.headers).toEqual({ accept: "application/vnd.github+json", "user-agent": "openregulars-update-check" });
    expect(fetchImpl.mock.calls[0]![1]?.body).toBeUndefined();
    expect((await settings.sectionView("about")).info?.["update"]).toMatchObject({ checked_at: DAY_TWO, latest_version: "0.3.2" });

    clock.now = new Date(DAY_THREE);
    expect(await use()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("remembers the first opening only", async () => {
    const { clock, settings } = await daily();

    await settings.run("about", "opened", {}, "owner-1");
    clock.now = new Date(DAY_TWO);
    await settings.run("about", "opened", {}, "owner-2");

    expect(settings.read<AboutSettings>("about").settings_opened_at).toBe(DAY_ONE);
  });

  it("counts a failed check as that day's one attempt and keeps the last good answer", async () => {
    const { clock, fetchImpl, settings, use } = await daily();
    await settings.run("about", "opened", {}, "owner-1");
    await settings.run("about", "check-updates", {}, "owner-1");
    fetchImpl.mockClear();

    clock.now = new Date(DAY_TWO);
    fetchImpl.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await use()).toBe(false);
    expect(await use()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await settings.sectionView("about")).info?.["update"]).toMatchObject({ checked_at: DAY_ONE });

    clock.now = new Date(DAY_THREE);
    expect(await use()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("asks nothing while the daily switch is off", async () => {
    const { clock, fetchImpl, settings, use } = await daily();
    await settings.run("about", "opened", {}, "owner-1");
    await settings.update("about", { values: { check_daily: false } });

    clock.now = new Date(DAY_TWO);
    expect(await use()).toBe(false);
    await expect(settings.run("about", "daily-check", {}, "owner-1")).resolves.toMatchObject({ result: { checked: false } });
    expect(fetchImpl).not.toHaveBeenCalled();

    await settings.update("about", { values: { check_daily: true } });
    expect(await use()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not check again on a day the owner already pressed the button", async () => {
    const { clock, fetchImpl, settings, use } = await daily();
    await settings.run("about", "opened", {}, "owner-1");

    clock.now = new Date(DAY_TWO);
    await settings.run("about", "check-updates", {}, "owner-1");
    expect(await use()).toBe(false);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("asks once when two servers share the database", async () => {
    const store = new MemoryStore();
    const here = await daily("v0.3.2", store);
    await here.settings.run("about", "opened", {}, "owner-1");
    const there = await daily("v0.3.2", store);

    here.clock.now = new Date(DAY_TWO);
    there.clock.now = new Date(DAY_TWO);
    const asked = await Promise.all([here.use(), there.use()]);

    expect(asked.filter(Boolean)).toHaveLength(1);
    expect(here.fetchImpl.mock.calls.length + there.fetchImpl.mock.calls.length).toBe(1);
  });

  it("keeps a switch the owner flipped while GitHub was answering", async () => {
    const { clock, fetchImpl, settings, use } = await daily();
    await settings.run("about", "opened", {}, "owner-1");
    clock.now = new Date(DAY_TWO);
    let answer: (response: Response) => void = () => undefined;
    fetchImpl.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));

    const checking = use();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await settings.update("about", { values: { check_daily: false } });
    answer(release("v0.4.0"));
    await checking;

    expect(settings.read<AboutSettings>("about")).toMatchObject({
      check_daily: false,
      update_check: { latest_version: "0.4.0" }
    });
  });

  it("does nothing on a server whose settings have no About", async () => {
    const settings = await SettingsService.create({
      store: new MemoryStore(),
      secrets: new SecretBox({ source: { kind: "memory", key: "example-master-key-for-unit-tests-0001" }, scope: "test" }),
      sections: []
    });

    expect(await dailyUpdateCheck(settings)).toBe(false);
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

  it("reads LIP_UPDATE_CHECK as true or false, and unset as on", () => {
    expect(resolveUpdateCheck({})).toBe(true);
    expect(resolveUpdateCheck({ LIP_UPDATE_CHECK: "  " })).toBe(true);
    expect(resolveUpdateCheck({ LIP_UPDATE_CHECK: "true" })).toBe(true);
    expect(resolveUpdateCheck({ LIP_UPDATE_CHECK: "false" })).toBe(false);
  });

  it("refuses a LIP_UPDATE_CHECK that is neither true nor false", () => {
    for (const value of ["no", "0", "off", "TRUE"]) {
      expect(() => resolveUpdateCheck({ LIP_UPDATE_CHECK: value }))
        .toThrowError(`LIP_UPDATE_CHECK must be true or false, not "${value}"`);
    }
  });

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
