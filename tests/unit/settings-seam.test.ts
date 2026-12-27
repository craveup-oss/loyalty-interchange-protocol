import { describe, expect, it } from "vitest";
import {
  GoogleConnectorError,
  SettingsError,
  SettingsService,
  googleSigningKey,
  settingsSection,
  type GmailSettings,
  type GmailSettingsStore,
  type GoogleSecretName,
  type GoogleSecretStore,
  type RegisteredSettingsSection,
  type SettingsSectionStore
} from "@loyalty-interchange/server";
import { MemoryStore, OTHER_MASTER, PASSWORD, box } from "./settings-fixtures.js";

const TOKEN = "example-refresh-token-from-google-1234";

interface MailSettings extends GmailSettings {
  tested_at?: string;
}

/** A connected-service section shaped like the Google one will be. */
const mail = (): RegisteredSettingsSection => settingsSection<MailSettings>({
  id: "mail",
  defaults: () => ({}),
  validate: (input, current) => ({ ...current, ...input }),
  secrets: {
    client_secret: { label: "client secret" },
    refresh_token: { label: "Google connection", internal: true },
    signing_key: { label: "signing key", internal: true }
  },
  facts: ({ secrets }) => ({ on: secrets["refresh_token"]?.set === true, main: secrets["refresh_token"]?.set ? "Connected" : "Not connected" }),
  afterSave: ({ before, after, secrets }) => {
    if (before.client_id !== after.client_id) {
      const { connection: _ended, ...rest } = after;
      return { values: rest, secrets: { refresh_token: null } };
    }
    if (secrets["client_secret"] !== undefined) {
      const { tested_at: _stale, ...rest } = after;
      return { values: rest };
    }
    return undefined;
  },
  actions: {
    peek: async ({ store, secrets }) => ({ reading: await store.readSecret("refresh_token"), listed: secrets })
  }
});

async function service(store = new MemoryStore(), secrets = box()) {
  const settings = await SettingsService.create({ store, secrets, sections: [mail()] });
  return { settings, store, mail: settings.section<MailSettings>("mail") };
}

const NAMES: Record<GoogleSecretName, string> = {
  "google.client_secret": "client_secret",
  "google.refresh_token": "refresh_token",
  "google.signing_key": "signing_key"
};

/** The two Google interfaces, written on the section store the way the Google builder will. */
function googleStores(store: SettingsSectionStore<MailSettings>): { secrets: GoogleSecretStore; gmail: GmailSettingsStore } {
  return {
    secrets: {
      async read(name) {
        const reading = await store.readSecret(NAMES[name]);
        if (reading.state === "unreadable") throw new GoogleConnectorError("reconnect_needed", "Connect Google again.");
        return reading.state === "saved" ? reading.value : undefined;
      },
      async write(name, value) { await store.change(() => ({ secrets: { [NAMES[name]]: value } })); },
      async remove(name) { await store.change(() => ({ secrets: { [NAMES[name]]: null } })); }
    },
    gmail: {
      read: () => store.values(),
      update: (change) => store.change(({ values }) => ({ values: change(values) }))
    }
  };
}

describe("secrets only the server may touch", () => {
  it("are never listed by Settings, not even as saved", async () => {
    const { settings, mail } = await service();
    await mail.change(() => ({ secrets: { refresh_token: TOKEN } }));

    const view = await settings.view();

    expect(view.sections["mail"]!.secrets).toEqual({ client_secret: { set: false } });
    expect(JSON.stringify(view)).not.toContain("refresh_token");
    expect(JSON.stringify(view)).not.toContain("1234");
    expect(view.sections["mail"]!.status).toEqual({ tone: "on", main: "Connected" });
  });

  it("cannot be written or removed through an owner's save", async () => {
    const { settings, mail } = await service();
    await mail.change(() => ({ secrets: { refresh_token: TOKEN } }));

    for (const value of ["planted-by-the-browser-000000", null]) {
      await expect(settings.update("mail", { secrets: { refresh_token: value } }))
        .rejects.toMatchObject({ status: 422, message: "That value cannot be saved here." });
    }
    expect(await mail.readSecret("refresh_token")).toEqual({ state: "saved", value: TOKEN });
  });

  it("are stored encrypted like the others", async () => {
    const { store, mail } = await service();
    await mail.change(() => ({ secrets: { refresh_token: TOKEN } }));

    expect(JSON.stringify(store.current)).not.toContain(TOKEN);
    expect(store.current!.state.version).toBe(1);
    expect(store.current!.state.sections["mail"]!.secrets!["refresh_token"]!.sealed.v).toBe(1);
  });

  it("show a section whether they are there, and never a problem to fix in Settings when unreadable", async () => {
    const { store, mail } = await service();
    await mail.change(() => ({ secrets: { refresh_token: TOKEN } }));
    const other = await service(store, box(OTHER_MASTER));

    const peek = await other.settings.run("mail", "peek", {}, "owner-1");

    expect(peek.result).toEqual({
      reading: { state: "unreadable" },
      listed: { client_secret: { set: false }, refresh_token: { set: false, unreadable: true }, signing_key: { set: false } }
    });
    expect(peek.section.status).toEqual({ tone: "off", main: "Not connected" });
  });
});

describe("a section's record for server code", () => {
  it("reads and changes values and secrets in one step", async () => {
    const { mail, store } = await service();

    const values = await mail.change(({ values, secrets }) => {
      expect(secrets).toEqual({ client_secret: "missing", refresh_token: "missing", signing_key: "missing" });
      return {
        values: { ...values, connection: { email: "owner@example.test", scopes: [], connected_at: "2026-12-27T00:00:00.000Z", state: "connected" as const } },
        secrets: { refresh_token: TOKEN }
      };
    });

    expect(values.connection?.email).toBe("owner@example.test");
    expect(store.saves).toBe(1);
    expect((await mail.values()).connection?.email).toBe("owner@example.test");
    expect(await mail.readSecret("refresh_token")).toEqual({ state: "saved", value: TOKEN });
    expect(await mail.readSecret("client_secret")).toEqual({ state: "missing" });
  });

  it("reads what another server stored, not what this one remembers", async () => {
    const here = await service();
    const there = await service(here.store);

    await there.mail.change(() => ({ values: { sender_name: "Example Bistro" }, secrets: { signing_key: "example-signing-key-000000000001" } }));

    expect(await here.mail.values()).toEqual({ sender_name: "Example Bistro" });
    expect(await here.mail.readSecret("signing_key")).toEqual({ state: "saved", value: "example-signing-key-000000000001" });
  });

  it("applies a change on top of a save another server made first", async () => {
    const here = await service();
    const there = await service(here.store);
    await there.settings.update("mail", { values: { sender_name: "Example Bistro" } });

    await here.mail.change(({ values }) => ({ values: { ...values, daily_limit: 200 } }));

    expect(await there.mail.values()).toEqual({ sender_name: "Example Bistro", daily_limit: 200 });
  });

  it("stores nothing when the edit refuses, and refuses names the section does not declare", async () => {
    const { mail, store } = await service();

    await expect(mail.change(() => { throw new SettingsError("Not now.", "not_now", 409); })).rejects.toMatchObject({ code: "not_now" });
    await expect(mail.change(() => ({ secrets: { other: "x" } }))).rejects.toThrowError("mail has no secret named other");
    await expect(mail.readSecret("other")).rejects.toThrowError("mail has no secret named other");
    await expect(mail.change(() => ({ secrets: { refresh_token: "" } }))).rejects.toThrowError("A secret cannot be empty");
    expect(store.saves).toBe(0);
  });

  it("tells a secret that was never saved from one that cannot be decrypted", async () => {
    const first = await service();
    const stores = googleStores(first.mail);
    const key = await googleSigningKey(stores.secrets);
    expect(await googleSigningKey(stores.secrets)).toBe(key);

    const rekeyed = await service(first.store, box(OTHER_MASTER));
    await expect(googleSigningKey(googleStores(rekeyed.mail).secrets)).rejects.toMatchObject({ code: "reconnect_needed" });
    expect(await first.mail.readSecret("signing_key")).toEqual({ state: "saved", value: key });
  });

  it("carries the Google stores: a connection made during a save survives it", async () => {
    const { settings, mail } = await service();
    const { secrets, gmail } = googleStores(mail);

    await Promise.all([
      settings.update("mail", { values: { sender_name: "Example Bistro" } }),
      gmail.update((current) => ({ ...current, daily_limit: 150 })),
      secrets.write("google.refresh_token", TOKEN)
    ]);
    await secrets.remove("google.client_secret");

    expect(await gmail.read()).toEqual({ sender_name: "Example Bistro", daily_limit: 150 });
    expect(await secrets.read("google.refresh_token")).toBe(TOKEN);
    expect(await secrets.read("google.client_secret")).toBeUndefined();
  });
});

describe("what a save clears in the same step", () => {
  it("ends the connection when the client ID changes, values and secret together", async () => {
    const { settings, mail, store } = await service();
    await settings.update("mail", { values: { client_id: "first.apps.example.test" }, secrets: { client_secret: PASSWORD } });
    await mail.change(({ values }) => ({
      values: { ...values, connection: { email: "owner@example.test", scopes: [], connected_at: "2026-12-27T00:00:00.000Z", state: "connected" as const } },
      secrets: { refresh_token: TOKEN }
    }));
    const saves = store.saves;

    const kept = await settings.update("mail", { values: { sender_name: "Example Bistro" } });
    expect(kept.section.values["connection"]).toBeDefined();
    expect(await mail.readSecret("refresh_token")).toMatchObject({ state: "saved" });

    const changed = await settings.update("mail", { values: { client_id: "second.apps.example.test" } });

    expect(store.saves).toBe(saves + 2);
    expect(changed.section.values).toEqual({ client_id: "second.apps.example.test", sender_name: "Example Bistro" });
    expect(await mail.readSecret("refresh_token")).toEqual({ state: "missing" });
    expect(await mail.readSecret("client_secret")).toMatchObject({ state: "saved" });
  });

  it("is told which secrets the save set or removed", async () => {
    const { settings } = await service();
    await settings.update("mail", { values: { tested_at: "2026-12-27T00:00:00.000Z" } });

    const untouched = await settings.update("mail", { values: { sender_name: "Example Bistro" } });
    expect(untouched.section.values["tested_at"]).toBeDefined();

    const replaced = await settings.update("mail", { secrets: { client_secret: PASSWORD } });
    expect(replaced.section.values).toEqual({ sender_name: "Example Bistro" });
    expect(replaced.section.secrets["client_secret"]).toEqual({ set: true, last4: "9876" });
  });

  it("does not run for server code or actions", async () => {
    const { mail } = await service();
    await mail.change(() => ({ values: { client_id: "first.apps.example.test" }, secrets: { refresh_token: TOKEN } }));

    await mail.change(({ values }) => ({ values: { ...values, client_id: "second.apps.example.test" } }));

    expect(await mail.readSecret("refresh_token")).toMatchObject({ state: "saved" });
  });
});

describe("what a save clears, for a section shaped like the AI one", () => {
  interface WriterSettings {
    provider?: string;
    address?: string;
    creativity?: number;
    test?: { ok: boolean };
  }
  const writer = settingsSection<WriterSettings>({
    id: "writer",
    defaults: () => ({}),
    validate: (input, current) => ({ ...current, ...input }),
    secrets: { api_key: { label: "API key" } },
    facts: ({ secrets }) => ({ on: secrets["api_key"]?.set === true, main: "Writing" }),
    afterSave: ({ before, after, secrets }) => {
      const moved = before.provider !== after.provider || before.address !== after.address;
      const dropKey = moved && secrets["api_key"] !== "set";
      if (!dropKey && !moved && secrets["api_key"] === undefined) return undefined;
      const { test: _stale, ...rest } = after;
      return { values: rest, ...(dropKey ? { secrets: { api_key: null } } : {}) };
    }
  });
  const KEY = "example-ai-provider-key-0000-4321";
  const start = async () => {
    const store = new MemoryStore();
    const settings = await SettingsService.create({ store, secrets: box(), sections: [writer] });
    await settings.update("writer", { values: { provider: "mistral" }, secrets: { api_key: KEY } });
    await settings.section<WriterSettings>("writer").change(({ values }) => ({ values: { ...values, test: { ok: true } } }));
    return { settings, store, section: settings.section<WriterSettings>("writer") };
  };

  it("keeps the key and the saved test through a save that changes neither", async () => {
    const { settings, section } = await start();

    const saved = await settings.update("writer", { values: { creativity: 2 } });

    expect(saved.section.values).toEqual({ provider: "mistral", creativity: 2, test: { ok: true } });
    expect(await section.readSecret("api_key")).toEqual({ state: "saved", value: KEY });
  });

  it("removes the key and the saved test when the provider or the address changes", async () => {
    for (const values of [{ provider: "anthropic" }, { address: "https://ai.example.test/v1" }]) {
      const { settings, section, store } = await start();
      const saves = store.saves;

      const saved = await settings.update("writer", { values });

      expect(store.saves).toBe(saves + 1);
      expect(saved.section.values["test"]).toBeUndefined();
      expect(saved.section.secrets["api_key"]).toEqual({ set: false });
      expect(await section.readSecret("api_key")).toEqual({ state: "missing" });
    }
  });

  it("keeps a new key that comes in the same save as the new provider", async () => {
    const { settings, section } = await start();
    const NEXT = "example-ai-provider-key-0000-8765";

    const saved = await settings.update("writer", { values: { provider: "anthropic" }, secrets: { api_key: NEXT } });

    expect(saved.section.secrets["api_key"]).toEqual({ set: true, last4: "8765" });
    expect(saved.section.values).toEqual({ provider: "anthropic" });
    expect(await section.readSecret("api_key")).toEqual({ state: "saved", value: NEXT });
  });

  it("removes the saved test when the key alone is replaced or removed", async () => {
    for (const api_key of ["example-ai-provider-key-0000-8765", null]) {
      const { settings } = await start();

      const saved = await settings.update("writer", { secrets: { api_key } });

      expect(saved.section.values).toEqual({ provider: "mistral" });
    }
  });
});

describe("the stored record", () => {
  it("keeps the shape earlier versions wrote and read, with sections it does not know left alone", async () => {
    const store = new MemoryStore();
    const written = "2026-12-01T00:00:00.000Z";
    store.current = {
      revision: 7,
      state: {
        version: 1,
        sections: {
          mail: { values: { client_id: "first.apps.example.test" }, updated_at: written },
          retired: { values: { kept: true }, updated_at: written }
        }
      }
    };
    const { mail } = await service(store);

    expect(await mail.values()).toEqual({ client_id: "first.apps.example.test" });
    expect(await mail.readSecret("refresh_token")).toEqual({ state: "missing" });
    await mail.change(({ values }) => ({ values: { ...values, sender_name: "Example Bistro" }, secrets: { refresh_token: TOKEN } }));

    const { state, revision } = store.current!;
    expect(revision).toBe(8);
    expect(Object.keys(state).sort()).toEqual(["sections", "version"]);
    expect(state.version).toBe(1);
    expect(state.sections["retired"]).toEqual({ values: { kept: true }, updated_at: written });
    expect(Object.keys(state.sections["mail"]!).sort()).toEqual(["secrets", "updated_at", "values"]);
    expect(Object.keys(state.sections["mail"]!.secrets!["refresh_token"]!).sort()).toEqual(["sealed", "updated_at"]);
  });
});

describe("a section's own routes", () => {
  const routed = (path: string): RegisteredSettingsSection => settingsSection<Record<string, never>>({
    id: "routed",
    defaults: () => ({}),
    validate: (_input, current) => current,
    facts: () => ({ on: false, main: "Off" }),
    routes: [{ method: "GET", path, handle: async () => ({ redirect: "/admin/" }) }]
  });

  it("must sit beside the Admin API and never inside the Settings API", async () => {
    for (const path of ["/admin/api/v1/settings", "/admin/api/v1/settings/about", "/lip/v1/members", "/admin/api/v1/", "/admin/api/v1/Google", "admin/api/v1/google"]) {
      await expect(SettingsService.create({ store: new MemoryStore(), secrets: box(), sections: [routed(path)] }))
        .rejects.toThrowError(`Invalid route in routed: ${path}`);
    }
    const settings = await SettingsService.create({ store: new MemoryStore(), secrets: box(), sections: [routed("/admin/api/v1/google/callback")] });
    expect(settings.publicRoutes().map(({ method, path }) => [method, path])).toEqual([["GET", "/admin/api/v1/google/callback"]]);
  });
});
