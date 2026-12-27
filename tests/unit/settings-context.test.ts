import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startMockServer } from "@loyalty-interchange/cli";
import {
  createDemoPlatform,
  resolvePrivateAiAddresses,
  resolvePublicUrl,
  settingsOptionsFromEnv,
  settingsSections,
  type AiUsageState,
  type SettingsSectionContext
} from "@loyalty-interchange/server";
import { AsyncSqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import { makeProgram } from "../fixtures.js";

const seen = vi.hoisted(() => ({ ai: [] as unknown[], google: [] as unknown[] }));
vi.mock("../../packages/server/src/settings-ai.js", () => ({
  aiSettingsSection: (context: unknown) => { seen.ai.push(context); return undefined; }
}));
vi.mock("../../packages/server/src/settings-google.js", () => ({
  googleSettingsSection: (context: unknown) => { seen.google.push(context); return undefined; }
}));

const asked = { at: "2026-12-27T10:00:00.000Z", task: "connection_test", provider: "mistral", model: "example-model" } as const;

describe("what the platform hands every Settings section", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const databasePath = (): string => {
    const directory = mkdtempSync(join(tmpdir(), "lip-settings-context-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    return join(directory, "reference.db");
  };
  const latest = (): SettingsSectionContext => seen.ai.at(-1) as SettingsSectionContext;

  afterEach(async () => {
    seen.ai.length = 0;
    seen.google.length = 0;
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it("is the safe choice unless whoever runs the server says otherwise", async () => {
    const platform = await createDemoPlatform({ databasePath: databasePath(), seed: false, program: makeProgram() });
    cleanups.push(() => platform.close());

    expect(latest().allowPrivateAiAddresses).toBe(false);
    expect(latest().publicUrl).toBeUndefined();
    expect(seen.google.at(-1)).toBe(latest());
    expect(Object.keys((await platform.settings.view()).sections)).toEqual(["about"]);
  });

  it("passes on the public address and the private AI switch it was started with", async () => {
    const platform = await createDemoPlatform({
      databasePath: databasePath(),
      seed: false,
      program: makeProgram(),
      publicUrl: "https://rewards.example.test",
      allowPrivateAiAddresses: true
    });
    cleanups.push(() => platform.close());

    expect(latest()).toMatchObject({ allowPrivateAiAddresses: true, publicUrl: "https://rewards.example.test" });
  });

  it("counts AI requests in the database, for every server on it, until a reset", async () => {
    const path = databasePath();
    const program = makeProgram();
    const first = await createDemoPlatform({ databasePath: path, seed: false, program });
    const reservation = await latest().aiUsage.reserve(asked, { since: "2026-12-01T00:00:00.000Z", limit: 1 });
    await first.close();

    const second = await createDemoPlatform({ databasePath: path, seed: false, program });
    expect(await latest().aiUsage.entries()).toEqual([{ id: reservation, ...asked }]);
    expect(await latest().aiUsage.reserve(asked, { since: "2026-12-01T00:00:00.000Z", limit: 1 })).toBeUndefined();
    await second.close();
    const raw = new AsyncSqliteStateStore<AiUsageState>({ path, key: `${program.program_id}:ai-usage` });
    expect((await raw.load())?.state.entries).toHaveLength(1);
    await raw.close();

    const third = await createDemoPlatform({ databasePath: path, seed: false, program, reset: true });
    cleanups.push(() => third.close());
    expect(await latest().aiUsage.entries()).toEqual([]);
  });

  it("is passed on by the server people run themselves", async () => {
    const running = await startMockServer({
      host: "127.0.0.1",
      port: 0,
      apiKey: "settings-context-root-key",
      seed: false,
      publicUrl: "https://rewards.example.test",
      allowPrivateAiAddresses: true
    });
    cleanups.push(() => running.close());
    expect(latest()).toMatchObject({ allowPrivateAiAddresses: true, publicUrl: "https://rewards.example.test" });

    const plain = await startMockServer({ host: "127.0.0.1", port: 0, apiKey: "settings-context-root-key", seed: false });
    cleanups.push(() => plain.close());
    expect(latest().allowPrivateAiAddresses).toBe(false);
  });

  it("is never switched on by the hosted product, which creates platforms for strangers", () => {
    const folder = new URL("../../apps/cloud/src/", import.meta.url);
    const sources = readdirSync(folder, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => readFileSync(new URL(file, folder), "utf8"));

    expect(sources.filter((source) => /create(Demo|PostgresProtocol)Platform\(/.test(source))).toHaveLength(2);
    for (const source of sources) {
      expect(source).not.toMatch(/allowPrivateAiAddresses|settingsOptionsFromEnv|resolvePrivateAiAddresses|LIP_AI_PRIVATE_ADDRESSES/);
    }
    expect(readFileSync(new URL("../../deploy/acme-sandbox/start-loyalty.sh", import.meta.url), "utf8"))
      .toContain('LIP_AI_PRIVATE_ADDRESSES="${LIP_AI_PRIVATE_ADDRESSES:-false}"');
  });

  it("keeps sections that do not exist yet out of Settings", () => {
    const context = { storage: { driver: "sqlite", persistent: true } } as SettingsSectionContext;
    expect(settingsSections(context).map(({ id }) => id)).toEqual(["about"]);
  });
});

describe("the switches for whoever runs the server", () => {
  it("reads LIP_PUBLIC_URL as the address of the server and nothing more", () => {
    expect(resolvePublicUrl({})).toBeUndefined();
    expect(resolvePublicUrl({ LIP_PUBLIC_URL: "  " })).toBeUndefined();
    expect(resolvePublicUrl({ LIP_PUBLIC_URL: " https://Rewards.Example.test/ " })).toBe("https://rewards.example.test");
    expect(resolvePublicUrl({ LIP_PUBLIC_URL: "http://localhost:3999" })).toBe("http://localhost:3999");
  });

  it("refuses to start with a LIP_PUBLIC_URL that is not one", () => {
    for (const value of ["rewards.example.test", "ftp://rewards.example.test", "https://rewards.example.test/admin", "https://rewards.example.test/?a=1", "https://rewards.example.test/#top", "https://owner:hidden@rewards.example.test"]) {
      expect(() => resolvePublicUrl({ LIP_PUBLIC_URL: value }))
        .toThrowError("LIP_PUBLIC_URL must be the address of this server and nothing after it, such as https://rewards.example.test");
    }
    expect(() => resolvePublicUrl({ LIP_PUBLIC_URL: "https://owner:hidden@rewards.example.test" })).not.toThrowError(/hidden/);
  });

  it("reads LIP_AI_PRIVATE_ADDRESSES strictly, with the default of the server that asks", () => {
    expect(resolvePrivateAiAddresses({}, true)).toBe(true);
    expect(resolvePrivateAiAddresses({ LIP_AI_PRIVATE_ADDRESSES: " " }, false)).toBe(false);
    expect(resolvePrivateAiAddresses({ LIP_AI_PRIVATE_ADDRESSES: "false" }, true)).toBe(false);
    expect(resolvePrivateAiAddresses({ LIP_AI_PRIVATE_ADDRESSES: " true " }, false)).toBe(true);
    expect(() => resolvePrivateAiAddresses({ LIP_AI_PRIVATE_ADDRESSES: "yes" }, true))
      .toThrowError('LIP_AI_PRIVATE_ADDRESSES must be true or false, not "yes"');
  });

  it("allows private AI addresses only where the server that asks would, unless told otherwise", () => {
    expect(settingsOptionsFromEnv({}, { privateAiByDefault: true })).toEqual({ allowPrivateAiAddresses: true });
    expect(settingsOptionsFromEnv({}, { privateAiByDefault: false })).toEqual({});
    expect(settingsOptionsFromEnv({ LIP_AI_PRIVATE_ADDRESSES: "true" }, { privateAiByDefault: false })).toEqual({ allowPrivateAiAddresses: true });
    expect(settingsOptionsFromEnv({ LIP_AI_PRIVATE_ADDRESSES: "false", LIP_PUBLIC_URL: "https://rewards.example.test" }, { privateAiByDefault: true }))
      .toEqual({ publicUrl: "https://rewards.example.test" });
  });
});
