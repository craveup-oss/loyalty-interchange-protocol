import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import type { AsyncStateStore } from "@loyalty-interchange/storage";
import { AsyncSqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import {
  SecretBox,
  SettingsError,
  SettingsService,
  createDemoPlatform,
  settingsSection,
  startReferenceServer,
  type DemoPlatform,
  type RegisteredSettingsSection,
  type RunningServer,
  type SecretKeySource,
  type SettingsState
} from "@loyalty-interchange/server";
import { makeProgram } from "../fixtures.js";
import { MASTER } from "./settings-fixtures.js";

export const API_KEY = "settings-http-root-key";

export interface ReceiptSettings {
  enabled: boolean;
  from: string;
  tested?: string;
}

export const receipts = settingsSection<ReceiptSettings>({
  id: "receipts",
  defaults: () => ({ enabled: false, from: "" }),
  validate(input, current) {
    const enabled = input["enabled"] ?? current.enabled;
    const from = input["from"] ?? current.from;
    if (typeof enabled !== "boolean" || typeof from !== "string" || (from !== "" && !from.includes("@"))) {
      throw new SettingsError("Enter a sending address like hello@example.test.");
    }
    return { ...current, enabled, from };
  },
  secrets: { api_key: { label: "API key", required: true } },
  facts: ({ values }) => ({ on: values.enabled, main: values.enabled ? `Sending from ${values.from}` : "Not sending" }),
  actions: {
    "send-test": async ({ change, actor }) => {
      await change((current) => ({ ...current, tested: actor }));
      return { sent: true };
    }
  }
});

export interface Harness {
  platform: DemoPlatform;
  running: RunningServer;
  settings: SettingsService;
  url: string;
}

export type Cleanups = Array<() => Promise<void> | void>;

/** A real server on a free port with Settings, torn down through `cleanups`. */
export async function startSettingsServer(cleanups: Cleanups, options: {
  source?: SecretKeySource;
  more?: RegisteredSettingsSection[];
  store?: AsyncStateStore<SettingsState>;
  server?: Partial<Parameters<typeof startReferenceServer>[1]>;
} = {}): Promise<Harness> {
  const directory = mkdtempSync(join(tmpdir(), "lip-settings-http-"));
  const databasePath = join(directory, "reference.db");
  const platform = await createDemoPlatform({ databasePath, seed: false, program: makeProgram() });
  const settings = await SettingsService.create({
    store: options.store ?? new AsyncSqliteStateStore<SettingsState>({ path: databasePath, key: "test:settings" }),
    secrets: new SecretBox({ source: options.source ?? { kind: "environment", key: MASTER }, scope: "test" }),
    sections: [receipts, ...options.more ?? []]
  });
  let running: RunningServer | undefined;
  cleanups.push(async () => {
    await running?.close();
    await settings.close();
    await platform.close();
    rmSync(directory, { recursive: true, force: true });
  });
  running = await startReferenceServer(platform.engine, {
    apiKey: API_KEY,
    persistState: (state) => platform.store.save(state),
    admin: { access: platform.access, settings, storage: platform.store.status },
    ...options.server
  });
  return { platform, running, settings, url: `${running.url}/admin/api/v1` };
}

export async function signIn(url: string, apiKey = API_KEY): Promise<{ cookie: string; csrf: string }> {
  const login = await fetch(`${url}/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: apiKey })
  });
  expect(login.status).toBe(204);
  const setCookies = login.headers.getSetCookie();
  return {
    cookie: setCookies.map((value) => value.split(";", 1)[0]).join("; "),
    csrf: decodeURIComponent(
      setCookies
        .find((value) => value.startsWith("lip_admin_csrf="))!
        .split(";", 1)[0]!
        .slice("lip_admin_csrf=".length)
    )
  };
}

export const json = (headers: Record<string, string>): Record<string, string> =>
  ({ ...headers, "content-type": "application/json" });
