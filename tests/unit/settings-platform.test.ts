import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startMockServer } from "@loyalty-interchange/cli";
import {
  SecretBox,
  SettingsService,
  createDemoPlatform,
  exportSqliteMigration,
  productVersion,
  settingsSection
} from "@loyalty-interchange/server";
import { AsyncSqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import { makeProgram } from "../fixtures.js";

describe("settings on the SQLite platform", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const databasePath = (): string => {
    const directory = mkdtempSync(join(tmpdir(), "lip-settings-platform-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    return join(directory, "reference.db");
  };

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it("offers About with the installed version, the database and telemetry", async () => {
    const path = databasePath();
    const platform = await createDemoPlatform({ databasePath: path, seed: false, program: makeProgram() });
    cleanups.push(() => platform.close());

    const view = await platform.settings.view();

    expect(Object.keys(view.sections)).toContain("about");
    expect(view.sections["about"]).toMatchObject({
      status: { tone: "on", main: `OpenRegulars ${productVersion()}`, quiet: "Not checked for updates yet" },
      info: {
        version: productVersion(),
        database: { driver: "sqlite", persistent: true, size_bytes: expect.any(Number) },
        telemetry: { enabled: false }
      }
    });
    expect((view.sections["about"]!.info!["database"] as { size_bytes: number }).size_bytes).toBeGreaterThan(0);
    expect(JSON.stringify(view)).not.toContain(path);
  });

  it("keeps its secret key in a file beside the database, made only when a secret is saved", async () => {
    const path = databasePath();
    const platform = await createDemoPlatform({ databasePath: path, seed: false, program: makeProgram() });
    cleanups.push(() => platform.close());

    expect((await platform.settings.view()).secret_storage).toEqual({ available: true, source: "key_file" });
    expect(existsSync(`${path}.secret-key`)).toBe(false);
  });

  it("uses the configured secret key instead of a key file", async () => {
    const platform = await createDemoPlatform({
      databasePath: databasePath(),
      seed: false,
      program: makeProgram(),
      secretKey: "example-master-key-for-unit-tests-0001"
    });
    cleanups.push(() => platform.close());

    expect((await platform.settings.view()).secret_storage).toEqual({ available: true, source: "environment" });
  });

  it("refuses to start with a secret key too short to protect anything", async () => {
    await expect(createDemoPlatform({
      databasePath: databasePath(),
      seed: false,
      program: makeProgram(),
      secretKey: "too-short"
    })).rejects.toThrowError(/LIP_SECRET_KEY must contain at least 32 characters/);
  });

  it("turns update checks off when the environment says so", async () => {
    vi.stubEnv("LIP_UPDATE_CHECK", "false");
    const platform = await createDemoPlatform({ databasePath: databasePath(), seed: false, program: makeProgram() });
    cleanups.push(() => platform.close());

    expect((await platform.settings.sectionView("about")).info).toMatchObject({ update_checks_off: true });
    await expect(platform.settings.run("about", "check-updates", {}, "owner-1")).rejects.toMatchObject({ code: "update_check_off" });
  });

  it("refuses to start with a LIP_UPDATE_CHECK it cannot read", async () => {
    vi.stubEnv("LIP_UPDATE_CHECK", "sometimes");

    await expect(createDemoPlatform({ databasePath: databasePath(), seed: false, program: makeProgram() }))
      .rejects.toThrowError('LIP_UPDATE_CHECK must be true or false, not "sometimes"');
  });

  it("leaves saved secrets out of a state export", async () => {
    const path = databasePath();
    const program = makeProgram();
    const password = "example-connection-password-9876";
    const platform = await createDemoPlatform({ databasePath: path, program });
    await platform.close();
    const settings = await SettingsService.create({
      store: new AsyncSqliteStateStore({ path, key: `${program.program_id}:settings` }),
      secrets: new SecretBox({
        source: { kind: "memory", key: "example-master-key-for-unit-tests-0001" },
        scope: "sqlite"
      }),
      sections: [settingsSection<{ from: string }>({
        id: "receipts",
        defaults: () => ({ from: "" }),
        validate: (input, current) => ({ from: typeof input["from"] === "string" ? input["from"] : current.from }),
        secrets: { api_key: { label: "API key" } },
        facts: () => ({ on: true, main: "Sending" })
      })]
    });
    await settings.update("receipts", { values: { from: "hello@example.test" }, secrets: { api_key: password } });
    await settings.close();

    const archive = JSON.stringify(exportSqliteMigration({ databasePath: path, program }));

    expect(archive).toContain(program.program_id);
    expect(archive).not.toContain(password);
    expect(archive).not.toContain("hello@example.test");
    expect(archive).not.toContain("api_key");
  });

  it("makes no request to anyone on a fresh install, however often Admin is read", async () => {
    const reach = globalThis.fetch;
    const outside: string[] = [];
    vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const address = new URL(input instanceof Request ? input.url : String(input));
      if (address.hostname === "127.0.0.1") return reach(input, init);
      outside.push(address.href);
      return Promise.reject(new TypeError("no outside requests in tests"));
    });
    const running = await startMockServer({ host: "127.0.0.1", port: 0, apiKey: "settings-mock-key", seed: false });
    cleanups.push(() => running.close());
    const headers = { authorization: "Bearer settings-mock-key" };

    for (let reads = 0; reads < 3; reads += 1) {
      expect((await fetch(`${running.url}/admin/api/v1/snapshot`, { headers })).status).toBe(200);
      const settings = await fetch(`${running.url}/admin/api/v1/settings`, { headers });
      expect(await settings.json()).toMatchObject({ sections: { about: { values: { check_daily: true } } } });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(outside).toEqual([]);
  });

  it("is served by the server that npm start runs", async () => {
    const running = await startMockServer({ host: "127.0.0.1", port: 0, apiKey: "settings-mock-key", seed: false });
    cleanups.push(() => running.close());
    const headers = { authorization: "Bearer settings-mock-key" };

    const settings = await fetch(`${running.url}/admin/api/v1/settings`, { headers });
    const snapshot = await fetch(`${running.url}/admin/api/v1/snapshot`, { headers });

    expect(settings.status).toBe(200);
    expect(await settings.json()).toMatchObject({
      secret_storage: { available: true, source: "memory" },
      sections: { about: { info: { version: productVersion(), database: { driver: "sqlite", persistent: false } } } }
    });
    expect(await snapshot.json()).toMatchObject({ settings_available: true, product_version: productVersion() });
  });
});
