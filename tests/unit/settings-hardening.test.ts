import { describe, expect, it } from "vitest";
import { SettingsService, settingsSection, type RegisteredSettingsSection, type SettingsState } from "@loyalty-interchange/server";
import { MemoryStore, OTHER_MASTER, box } from "./settings-fixtures.js";

const TOKEN = "example-refresh-token-from-google-1234";

interface LinkSettings {
  on?: boolean;
  label?: string;
}

const link = (): RegisteredSettingsSection => settingsSection<LinkSettings>({
  id: "link",
  defaults: () => ({}),
  validate: (input, current) => ({ ...current, ...input }),
  secrets: {
    refresh_token: { label: "Google connection", internal: true, required: true, fix: "Connect Google again." },
    signing_key: { label: "signing key", internal: true }
  },
  facts: ({ values }) => ({ on: values.on === true, main: values.on ? "Connected" : "Off" }),
  actions: {
    look: async (context) => ({ keys: Object.keys(context).sort(), values: context.values, secrets: context.secrets }),
    nothing: async ({ store }) => store.change(({ values }) => ({ values })),
    "nothing-at-all": async ({ store }) => store.change(() => ({}))
  }
});

/** Two servers on one database. */
async function pair(secrets = box()) {
  const store = new MemoryStore();
  const here = await SettingsService.create({ store, secrets, sections: [link()] });
  const there = await SettingsService.create({ store, secrets, sections: [link()] });
  return { store, here, there };
}

describe("a section's own routes", () => {
  const routed = (id: string, paths: string[]): RegisteredSettingsSection => settingsSection<Record<string, never>>({
    id,
    defaults: () => ({}),
    validate: (_input, current) => current,
    facts: () => ({ on: false, main: "Off" }),
    routes: paths.map((path) => ({ method: "GET" as const, path, handle: async () => ({ redirect: "/admin/" }) }))
  });
  const create = (sections: RegisteredSettingsSection[]) => SettingsService.create({ store: new MemoryStore(), secrets: box(), sections });

  it("live only under the section's own connect address", async () => {
    for (const path of [
      "/admin/api/v1/google/callback",
      "/admin/api/v1/connect/other/callback",
      "/admin/api/v1/connect/google",
      "/admin/api/v1/connect/google/",
      "/admin/api/v1/connect/google/Callback",
      "/admin/api/v1/connect/google/../settings",
      "/admin/api/v1/connect/googled/callback",
      "/admin/api/v1/settings/google/callback",
      "/admin/api/v1/session"
    ]) {
      await expect(create([routed("google", [path])])).rejects.toThrowError(`Invalid route in google: ${path}`);
    }
    const settings = await create([routed("google", ["/admin/api/v1/connect/google/callback", "/admin/api/v1/connect/google/done/now"])]);
    expect(settings.publicRoutes().map(({ sectionId, path }) => [sectionId, path])).toEqual([
      ["google", "/admin/api/v1/connect/google/callback"],
      ["google", "/admin/api/v1/connect/google/done/now"]
    ]);
  });

  it("cannot be registered twice", async () => {
    await expect(create([routed("google", ["/admin/api/v1/connect/google/callback", "/admin/api/v1/connect/google/callback"])]))
      .rejects.toThrowError("Route /admin/api/v1/connect/google/callback is registered more than once");
  });
});

describe("what an action is handed", () => {
  it("has no way to read a secret except the store", async () => {
    const { here } = await pair();

    const { result } = await here.run("link", "look", {}, "owner-1");

    expect((result as { keys: string[] }).keys).toEqual(["actor", "change", "input", "secrets", "store", "values"]);
  });

  it("sees what another server saved, not what this one remembers", async () => {
    const { here, there } = await pair();
    await there.update("link", { values: { label: "Saved elsewhere" } });
    await there.section<LinkSettings>("link").change(() => ({ secrets: { refresh_token: TOKEN } }));

    const { result } = await here.run("link", "look", {}, "owner-1");

    expect(result).toMatchObject({ values: { label: "Saved elsewhere" }, secrets: { refresh_token: { set: true } } });
  });
});

describe("an action that saves nothing", () => {
  it("answers with the latest revision and section, even on a server that fell behind", async () => {
    const { here, there } = await pair();
    await here.update("link", { values: { label: "First" } });
    const saved = await there.update("link", { values: { label: "Second" } });

    const answer = await here.run("link", "look", {}, "owner-1");

    expect(answer.revision).toBe(saved.revision);
    expect(answer.section.values).toEqual({ label: "Second" });
  });

  it("writes nothing when its change changes nothing", async () => {
    const { here, store } = await pair();
    await here.update("link", { values: { label: "First" } });
    const { saves, current } = store;

    const same = await here.run("link", "nothing", {}, "owner-1");
    const none = await here.run("link", "nothing-at-all", {}, "owner-1");
    await here.section<LinkSettings>("link").change(() => ({ secrets: { signing_key: null } }));

    expect(store.saves).toBe(saves);
    expect(store.current).toEqual(current);
    expect(same.revision).toBe(current!.revision);
    expect(same.result).toEqual({ label: "First" });
    expect(none.section.updated_at).toBe(current!.state.sections["link"]!.updated_at);
  });

  it("still decides that on the latest record", async () => {
    const { here, there, store } = await pair();
    await here.update("link", { values: { label: "First" } });
    await there.update("link", { values: { label: "Second" } });
    const saves = store.saves;

    const values = await here.section<LinkSettings>("link").change(({ values: current }) => ({ values: { ...current, label: "Second" } }));

    expect(values).toEqual({ label: "Second" });
    expect(store.saves).toBe(saves);
  });
});

describe("a change made by server code under contention", () => {
  it("is kept after more conflicts than an owner's save would wait for", async () => {
    const { here, store } = await pair();
    store.conflicts = 10;

    await here.section<LinkSettings>("link").change(() => ({ secrets: { refresh_token: TOKEN } }));

    expect(await here.section<LinkSettings>("link").readSecret("refresh_token")).toEqual({ state: "saved", value: TOKEN });
  });

  it("gives up after a bounded number of tries, and an owner's save after four", async () => {
    const { here, store } = await pair();
    store.conflicts = Number.POSITIVE_INFINITY;
    let saves = store.saves;

    await expect(here.section<LinkSettings>("link").change(() => ({ secrets: { refresh_token: TOKEN } })))
      .rejects.toMatchObject({ code: "settings_conflict", status: 409 });
    expect(store.saves - saves).toBe(24);

    saves = store.saves;
    await expect(here.update("link", { values: { label: "First" } })).rejects.toMatchObject({ code: "settings_conflict" });
    expect(store.saves - saves).toBe(4);
  });
});

describe("a required secret only the server keeps", () => {
  it("says what to do when it is missing while the section is on, and nothing while it is off", async () => {
    const { here } = await pair();

    expect((await here.view()).sections["link"]!.status).toEqual({ tone: "off", main: "Off" });
    const on = await here.update("link", { values: { on: true } });

    expect(on.section.status).toEqual({
      tone: "attention",
      main: "The Google connection is missing",
      problem: { message: "The Google connection is missing.", fix: "Connect Google again." }
    });
    expect(on.section.secrets).toEqual({});
  });

  it("says so when it cannot be read, and is quiet once it is there", async () => {
    const store = new MemoryStore();
    const first = await SettingsService.create({ store, secrets: box(), sections: [link()] });
    await first.update("link", { values: { on: true } });
    await first.section<LinkSettings>("link").change(() => ({ secrets: { refresh_token: TOKEN, signing_key: "example-signing-key-000000001" } }));
    expect((await first.view()).sections["link"]!.status).toEqual({ tone: "on", main: "Connected" });

    const other = await SettingsService.create({ store, secrets: box(OTHER_MASTER), sections: [link()] });
    const view = (await other.view()).sections["link"]!;

    expect(view.status).toEqual({
      tone: "attention",
      main: "The Google connection needs to be set up again",
      problem: { message: "OpenRegulars can no longer read the saved Google connection.", fix: "Connect Google again." }
    });
    expect(JSON.stringify(view)).not.toContain("signing key");
  });

  it("keeps the stored record's shape", async () => {
    const { here, store } = await pair();
    await here.section<LinkSettings>("link").change(() => ({ secrets: { refresh_token: TOKEN } }));

    const state: SettingsState = store.current!.state;
    expect(state.version).toBe(1);
    expect(Object.keys(state.sections["link"]!).sort()).toEqual(["secrets", "updated_at", "values"]);
  });
});

describe("a save whose answer cannot be read back", () => {
  it("is still reported as saved, with what was just stored", async () => {
    const { here, store } = await pair();
    await here.update("link", { values: { label: "First" } });
    const load = store.load.bind(store);
    let failing = false;
    store.load = async () => {
      if (failing) throw new Error("database went away");
      return load();
    };

    failing = true;
    const saved = await here.update("link", { values: { label: "Second" } });
    failing = false;

    expect(saved.revision).toBe(store.current!.revision);
    expect(saved.section.values).toEqual({ label: "Second" });
    expect(store.current!.state.sections["link"]!.values).toEqual({ label: "Second" });
  });
});
