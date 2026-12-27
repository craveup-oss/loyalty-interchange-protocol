import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AsyncStateStore, VersionedState } from "@loyalty-interchange/storage";
import {
  SecretBox,
  SettingsService,
  aboutSection,
  isNewerVersion,
  productVersion,
  sqliteDatabaseBytes,
  type AboutSectionOptions,
  type SettingsState
} from "@loyalty-interchange/server";

class MemoryStore implements AsyncStateStore<SettingsState> {
  public current: VersionedState<SettingsState> | null = null;
  public async load(): Promise<VersionedState<SettingsState> | null> {
    return this.current ? structuredClone(this.current) : null;
  }
  public async save(state: SettingsState): Promise<number> {
    const revision = (this.current?.revision ?? 0) + 1;
    this.current = { state: structuredClone(state), revision };
    return revision;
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

  it("has nothing the owner can change by hand", async () => {
    const { settings } = await about();

    await expect(settings.update("about", {
      values: { update_check: { checked_at: "2026-12-26T10:53:00.000Z", latest_version: "0.3.2", release_url: "https://example.test" } }
    })).rejects.toMatchObject({ status: 422 });
  });

  it("asks GitHub only when told to, and sends nothing about this install", async () => {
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
      tone: "attention",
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
