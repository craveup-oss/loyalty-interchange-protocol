import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateRevisionConflictError, type AsyncStateStore, type VersionedState } from "@loyalty-interchange/storage";
import { AsyncSqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import {
  SecretBox,
  SettingsError,
  SettingsService,
  resolveSecretKey,
  settingsSection,
  type RegisteredSettingsSection,
  type SettingsState
} from "@loyalty-interchange/server";

const MASTER = "example-master-key-for-unit-tests-0001";
const OTHER_MASTER = "example-master-key-for-unit-tests-0002";
const PASSWORD = "example-connection-password-9876";

interface ReceiptSettings {
  enabled: boolean;
  from: string;
  sent?: number;
}

let gate: Promise<void> = Promise.resolve();

const receipts = (): RegisteredSettingsSection => settingsSection<ReceiptSettings>({
  id: "receipts",
  defaults: () => ({ enabled: false, from: "" }),
  validate(input, current) {
    const enabled = input["enabled"] ?? current.enabled;
    const from = input["from"] ?? current.from;
    if (typeof enabled !== "boolean") throw new SettingsError("Choose on or off.");
    if (typeof from !== "string" || (from !== "" && !from.includes("@"))) {
      throw new SettingsError("Enter a sending address like hello@example.test.");
    }
    return { ...current, enabled, from };
  },
  secrets: { api_key: { label: "API key", required: true }, note: { label: "note" } },
  facts: ({ values }) => values.enabled
    ? { on: true, main: `Sending from ${values.from}` }
    : { on: false, main: "Not sending" },
  info: ({ values }) => ({ sent: values.sent ?? 0 }),
  shell: ({ values }) => ({ receipts_on: values.enabled }),
  actions: {
    "count-later": async ({ change }) => {
      await gate;
      return change((current) => ({ ...current, sent: (current.sent ?? 0) + 1 }));
    },
    "count-once": async ({ change }) => change((current) => {
      if (current.sent) throw new SettingsError("Already counted.", "already_counted", 409);
      return { ...current, sent: 1 };
    }),
    "count-one": async ({ values, save, input, actor, secret }) => {
      await save({ ...values, sent: (values.sent ?? 0) + 1 });
      return { counted_by: actor, echo: input["echo"], has_key: secret("api_key") !== undefined };
    },
    fail: async () => {
      throw new SettingsError("The provider said no.", "provider_refused", 502);
    }
  }
});

class MemoryStore implements AsyncStateStore<SettingsState> {
  public current: VersionedState<SettingsState> | null = null;
  public failNextSave = false;
  public closed = false;

  public async load(): Promise<VersionedState<SettingsState> | null> {
    return this.current ? structuredClone(this.current) : null;
  }

  public async save(state: SettingsState, expectedRevision?: number): Promise<number> {
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new Error("disk full");
    }
    const actual = this.current?.revision ?? 0;
    if (expectedRevision !== undefined && expectedRevision !== actual) {
      throw new StateRevisionConflictError(expectedRevision, actual);
    }
    this.current = { state: structuredClone(state), revision: actual + 1 };
    return actual + 1;
  }

  public async clear(): Promise<void> {
    this.current = null;
  }

  public async close(): Promise<void> {
    this.closed = true;
  }
}

const box = (master = MASTER): SecretBox =>
  new SecretBox({ source: { kind: "environment", key: master }, scope: "test" });

async function service(store: AsyncStateStore<SettingsState> = new MemoryStore(), secrets = box()) {
  return SettingsService.create({ store, secrets, sections: [receipts()] });
}

describe("settings service", () => {
  const cleanups: Array<() => void> = [];
  const tempPath = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "lip-settings-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "state.db");
  };
  const sqlite = (path: string) => new AsyncSqliteStateStore<SettingsState>({ path, key: "demo:settings" });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("starts every section at its defaults with a status", async () => {
    const settings = await service();
    const view = await settings.view();

    expect(view.secret_storage).toEqual({ available: true, source: "environment" });
    expect(view.sections["receipts"]).toEqual({
      values: { enabled: false, from: "" },
      secrets: { api_key: { set: false }, note: { set: false } },
      status: { tone: "off", main: "Not sending" },
      info: { sent: 0 }
    });
    expect(settings.read<ReceiptSettings>("receipts")).toEqual({ enabled: false, from: "" });
    expect(settings.sectionIds()).toEqual(["receipts"]);
    expect(settings.actionNames("receipts")).toEqual(["count-later", "count-once", "count-one", "fail"]);
  });

  it("saves one section's values and keeps them across a restart", async () => {
    const path = tempPath();
    const first = await service(sqlite(path));
    const saved = await first.update("receipts", { values: { from: "hello@example.test" } });
    await first.update("receipts", { values: { enabled: true } });
    await first.close();

    const second = await service(sqlite(path));
    try {
      expect(saved.values).toEqual({ enabled: false, from: "hello@example.test" });
      expect(saved.updated_at).toMatch(/^\d{4}-/);
      expect(second.read<ReceiptSettings>("receipts")).toEqual({ enabled: true, from: "hello@example.test" });
      expect((await second.view()).revision).toBe(2);
    } finally {
      await second.close();
    }
  });

  it("refuses values the section does not accept and keeps what was saved", async () => {
    const settings = await service();

    await expect(settings.update("receipts", { values: { from: "not-an-address" } }))
      .rejects.toMatchObject({ status: 422, code: "validation_failed", message: "Enter a sending address like hello@example.test." });
    expect(settings.read<ReceiptSettings>("receipts").from).toBe("");
  });

  it("refuses a request it does not understand", async () => {
    const settings = await service();
    const refused: unknown[] = [
      null,
      [],
      "enabled",
      {},
      { values: [] },
      { values: {}, extra: true },
      { secrets: [] },
      { secrets: { unknown: "x" } },
      { secrets: { api_key: 42 } },
      { secrets: { api_key: "   " } },
      { secrets: { api_key: "x".repeat(4097) } }
    ];

    for (const input of refused) {
      await expect(settings.update("receipts", input)).rejects.toMatchObject({ status: 422 });
    }
    await expect(settings.update("unknown", { values: {} })).rejects.toMatchObject({ status: 404 });
    expect(() => settings.read("unknown")).toThrowError(SettingsError);
  });

  it("stores a secret encrypted and never shows it to a reader", async () => {
    const store = new MemoryStore();
    const settings = await service(store);
    const saved = await settings.update("receipts", {
      values: { enabled: true, from: "hello@example.test" },
      secrets: { api_key: `  ${PASSWORD}\n` }
    });
    const view = await settings.view();

    expect(saved.secrets["api_key"]).toEqual({ set: true, last4: "9876" });
    expect(saved.status).toEqual({ tone: "on", main: "Sending from hello@example.test" });
    expect(settings.secret("receipts", "api_key")).toBe(PASSWORD);
    expect(JSON.stringify(store.current)).not.toContain(PASSWORD);
    expect(JSON.stringify(saved)).not.toContain(PASSWORD);
    expect(JSON.stringify(view)).not.toContain(PASSWORD);
    expect(JSON.stringify(view)).not.toContain(store.current!.state.sections["receipts"]!.secrets!["api_key"]!.sealed.data);
  });

  it("shows no last characters of a short secret", async () => {
    const settings = await service();
    const saved = await settings.update("receipts", { secrets: { note: "short-one" } });

    expect(saved.secrets["note"]).toEqual({ set: true });
    expect(settings.secret("receipts", "note")).toBe("short-one");
  });

  it("removes a secret when asked", async () => {
    const store = new MemoryStore();
    const settings = await service(store);
    await settings.update("receipts", { secrets: { api_key: PASSWORD, note: "short-one" } });
    const cleared = await settings.update("receipts", { secrets: { api_key: null } });

    expect(cleared.secrets).toEqual({ api_key: { set: false }, note: { set: true } });
    expect(settings.secret("receipts", "api_key")).toBeUndefined();
    expect(Object.keys(store.current!.state.sections["receipts"]!.secrets!)).toEqual(["note"]);
  });

  it("asks for a secret again when the key that saved it is gone", async () => {
    const store = new MemoryStore();
    const first = await service(store);
    await first.update("receipts", {
      values: { enabled: true, from: "hello@example.test" },
      secrets: { api_key: PASSWORD }
    });

    const second = await service(store, box(OTHER_MASTER));
    const view = await second.view();

    expect(view.sections["receipts"]!.secrets["api_key"]).toEqual({ set: false, unreadable: true });
    expect(view.sections["receipts"]!.status).toMatchObject({
      tone: "attention",
      problem: { fix: "Enter the API key again." }
    });
    expect(second.secret("receipts", "api_key")).toBeUndefined();

    const fixed = await second.update("receipts", { secrets: { api_key: PASSWORD } });
    expect(fixed.secrets["api_key"]).toEqual({ set: true, last4: "9876" });
    expect(fixed.status.tone).toBe("on");
  });

  it("says why a secret cannot be saved when the server has no secret key", async () => {
    const missing = new SecretBox({
      source: resolveSecretKey({ env: {}, driver: "postgres" }),
      scope: "test"
    });
    const settings = await service(new MemoryStore(), missing);

    await expect(settings.update("receipts", { secrets: { api_key: PASSWORD } })).rejects.toMatchObject({
      status: 409,
      code: "secret_storage_unavailable",
      message: expect.stringContaining("LIP_SECRET_KEY")
    });
    const saved = await settings.update("receipts", { values: { from: "hello@example.test" } });
    expect(saved.values["from"]).toBe("hello@example.test");
    expect((await settings.view()).secret_storage).toMatchObject({ available: false, source: "missing" });
  });

  it("keeps the old values when saving fails", async () => {
    const store = new MemoryStore();
    const settings = await service(store);
    store.failNextSave = true;

    await expect(settings.update("receipts", { values: { from: "hello@example.test" } }))
      .rejects.toThrowError("disk full");
    expect(settings.read<ReceiptSettings>("receipts").from).toBe("");
    expect((await settings.view()).sections["receipts"]!.values["from"]).toBe("");
  });

  it("applies a change on top of what another server saved meanwhile", async () => {
    const store = new MemoryStore();
    const here = await service(store);
    const there = await service(store);
    await there.update("receipts", { values: { from: "other@example.test" } });

    const saved = await here.update("receipts", { values: { enabled: true } });

    expect(saved.values).toEqual({ enabled: true, from: "other@example.test" });
    expect((await there.view()).sections["receipts"]!.values).toEqual({ enabled: true, from: "other@example.test" });
  });

  it("applies overlapping changes one after another", async () => {
    const settings = await service();

    await Promise.all([
      settings.update("receipts", { values: { from: "hello@example.test" } }),
      settings.update("receipts", { values: { enabled: true } })
    ]);

    expect(settings.read<ReceiptSettings>("receipts")).toEqual({ enabled: true, from: "hello@example.test" });
  });

  it("keeps stored sections it does not know about", async () => {
    const store = new MemoryStore();
    await store.save({
      version: 1,
      sections: { later: { values: { kept: true }, updated_at: "2026-12-01T00:00:00.000Z" } }
    });
    const settings = await service(store);
    await settings.update("receipts", { values: { from: "hello@example.test" } });

    expect(store.current!.state.sections["later"]).toEqual({
      values: { kept: true },
      updated_at: "2026-12-01T00:00:00.000Z"
    });
    expect(Object.keys((await settings.view()).sections)).toEqual(["receipts"]);
  });

  it("runs a section's action and saves what the action learned", async () => {
    const store = new MemoryStore();
    const settings = await service(store);
    const outcome = await settings.run("receipts", "count-one", { echo: "hi" }, "owner-1");

    expect(outcome.result).toEqual({ counted_by: "owner-1", echo: "hi", has_key: false });
    expect(outcome.section.info).toEqual({ sent: 1 });
    expect(store.current!.state.sections["receipts"]!.values["sent"]).toBe(1);
    await expect(settings.run("receipts", "fail", {}, "owner-1"))
      .rejects.toMatchObject({ status: 502, code: "provider_refused", message: "The provider said no." });
    await expect(settings.run("receipts", "unknown", {}, "owner-1")).rejects.toMatchObject({ status: 404 });
    await expect(settings.run("unknown", "count-one", {}, "owner-1")).rejects.toMatchObject({ status: 404 });
    await expect(settings.run("receipts", "count-one", [], "owner-1")).rejects.toMatchObject({ status: 422 });
  });

  it("lets an action add what it learned without undoing a change made meanwhile", async () => {
    const settings = await service();
    let open: () => void = () => undefined;
    gate = new Promise((resolve) => { open = resolve; });

    const running = settings.run("receipts", "count-later", {}, "owner-1");
    await settings.update("receipts", { values: { enabled: true, from: "hello@example.test" } });
    open();
    const outcome = await running;

    expect(outcome.result).toEqual({ enabled: true, from: "hello@example.test", sent: 1 });
    expect(settings.read<ReceiptSettings>("receipts")).toEqual({ enabled: true, from: "hello@example.test", sent: 1 });
  });

  it("lets an action refuse a change after looking at what is stored now", async () => {
    const store = new MemoryStore();
    const here = await service(store);
    const there = await service(store);
    await there.update("receipts", { values: { from: "other@example.test" } });

    await here.run("receipts", "count-once", {}, "owner-1");
    expect(here.read<ReceiptSettings>("receipts")).toEqual({ enabled: false, from: "other@example.test", sent: 1 });

    const revision = store.current!.revision;
    await expect(there.run("receipts", "count-once", {}, "owner-1"))
      .rejects.toMatchObject({ status: 409, code: "already_counted" });
    expect(store.current!.revision).toBe(revision);
  });

  it("collects the small facts sections offer to every Admin page", async () => {
    const settings = await service();

    expect(settings.shell()).toEqual({ receipts_on: false });
    await settings.update("receipts", { values: { enabled: true, from: "hello@example.test" } });
    expect(settings.shell()).toEqual({ receipts_on: true });
  });

  it("starts empty again after a reset", async () => {
    const store = new MemoryStore();
    const first = await service(store);
    await first.update("receipts", { values: { from: "hello@example.test" } });

    const second = await SettingsService.create({ store, secrets: box(), sections: [receipts()], reset: true });

    expect(second.read<ReceiptSettings>("receipts").from).toBe("");
  });

  it("refuses stored settings from a format it does not know and closes the store", async () => {
    const store = new MemoryStore();
    store.current = { state: { version: 2, sections: {} } as unknown as SettingsState, revision: 1 };

    await expect(service(store)).rejects.toThrowError(/Stored settings/);
    expect(store.closed).toBe(true);
  });

  it("refuses sections that would collide or break a URL", async () => {
    const create = (sections: RegisteredSettingsSection[]) =>
      SettingsService.create({ store: new MemoryStore(), secrets: box(), sections });

    await expect(create([receipts(), receipts()])).rejects.toThrowError(/more than once/);
    await expect(create([{ ...receipts(), id: "Not Valid" }])).rejects.toThrowError(/section id/);
    await expect(create([{ ...receipts(), secrets: { "Bad Name": { label: "x" } } }])).rejects.toThrowError(/secret name/);
    await expect(create([{ ...receipts(), actions: { "Bad Name": async () => undefined } }])).rejects.toThrowError(/action name/);
  });
});
