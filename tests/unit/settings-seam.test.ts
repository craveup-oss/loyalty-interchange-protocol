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
import { AiError } from "../../packages/server/src/ai/errors.js";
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
    fail: async ({ input }) => {
      if (input["as"] === "google") throw new GoogleConnectorError("reconnect_needed", "Connect Google again.", 409);
      if (input["as"] === "ai") throw new AiError("wrong_key");
      throw Object.assign(new Error("database password is hunter"), { code: "leaky", status: 418 });
    },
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
