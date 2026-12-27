import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SecretBox,
  SettingsService,
  settingsSection,
  type RegisteredSettingsSection
} from "@loyalty-interchange/server";
import { MemoryStore, PASSWORD, box } from "./settings-fixtures.js";

interface NoteSettings {
  text: string;
  seen?: number;
}

/** Holds a section's `info` open, the way a slow database size query would. */
function gated(): { wait: () => Promise<void>; hold: () => void; release: () => void } {
  let waiting: Promise<void> = Promise.resolve();
  let open: () => void = () => undefined;
  return {
    wait: () => waiting,
    hold: () => { waiting = new Promise((resolve) => { open = resolve; }); },
    release: () => open()
  };
}

function notes(id: string, info: () => Promise<void> = async () => undefined, seen: string[][] = []): RegisteredSettingsSection {
  return settingsSection<NoteSettings>({
    id,
    defaults: () => ({ text: "" }),
    validate: (input, current) => ({ ...current, text: String(input["text"] ?? current.text) }),
    facts: ({ values }) => ({ on: values.text !== "", main: values.text || "Empty" }),
    info: async () => {
      await info();
      return {};
    },
    actions: {
      look: async (context) => {
        seen.push(Object.keys(context));
        await context.change((current) => ({ ...current, seen: (current.seen ?? 0) + 1 }));
        return { looked: true };
      }
    }
  });
}

async function service(sections: RegisteredSettingsSection[], store = new MemoryStore()) {
  return { settings: await SettingsService.create({ store, secrets: box(), sections }), store };
}

describe("the revision a settings answer carries", () => {
  it("answers a save with the revision of the state its section shows", async () => {
    const gate = gated();
    const { settings } = await service([notes("notes", gate.wait)]);

    gate.hold();
    const first = settings.update("notes", { values: { text: "first" } });
    await new Promise((resolve) => setImmediate(resolve));
    const second = settings.update("notes", { values: { text: "second" } });
    await new Promise((resolve) => setImmediate(resolve));
    gate.release();

    expect(await first).toMatchObject({ revision: 1, section: { values: { text: "first" } } });
    expect(await second).toMatchObject({ revision: 2, section: { values: { text: "second" } } });
  });

  it("answers an action with the revision after what the action saved", async () => {
    const { settings } = await service([notes("notes")]);

    const outcome = await settings.run("notes", "look", {}, "owner-1");

    expect(outcome).toMatchObject({ revision: 1, result: { looked: true }, section: { values: { seen: 1 } } });
    expect(settings.currentRevision()).toBe(1);
  });

  it("reads every section at the one revision it reports", async () => {
    const gate = gated();
    const { settings } = await service([notes("first", gate.wait), notes("second")]);
    await settings.update("second", { values: { text: "before" } });

    gate.hold();
    const reading = settings.view();
    await new Promise((resolve) => setImmediate(resolve));
    const saved = settings.update("second", { values: { text: "after" } });
    await new Promise((resolve) => setImmediate(resolve));
    gate.release();
    const view = await reading;
    await saved;

    expect(view.revision).toBe(1);
    expect(view.sections["second"]!.values).toEqual({ text: "before" });
  });
});

describe("saving while another server keeps saving", () => {
  it("tries again on top of the other server's state a few times", async () => {
    const { settings, store } = await service([notes("notes")]);
    store.conflicts = 3;

    const saved = await settings.update("notes", { values: { text: "kept" } });

    expect(saved.section.values).toEqual({ text: "kept" });
    expect(store.saves).toBe(4);
  });

  it("gives up after a few tries and says so in plain words", async () => {
    const { settings, store } = await service([notes("notes")]);
    store.conflicts = Number.POSITIVE_INFINITY;

    await expect(settings.update("notes", { values: { text: "lost" } })).rejects.toMatchObject({
      name: "SettingsError",
      status: 409,
      code: "settings_conflict",
      message: "Settings were changed somewhere else. Try again."
    });
    expect(store.saves).toBe(4);
    expect(settings.read<NoteSettings>("notes").text).toBe("");
  });
});

describe("what an action may do", () => {
  it("can only change values on top of what is stored, never overwrite them", async () => {
    const seen: string[][] = [];
    const { settings } = await service([notes("notes", undefined, seen)]);

    await settings.run("notes", "look", {}, "owner-1");

    expect(seen[0]).toContain("change");
    expect(seen[0]).not.toContain("save");
  });
});

describe("a key file the server can no longer read", () => {
  it("gives the same way out in the status and when saving is refused", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-settings-key-"));
    const path = join(directory, "reference.db.secret-key");
    const keyed = (): SecretBox => new SecretBox({ source: { kind: "key_file", path }, scope: "sqlite" });
    const vault = settingsSection<{ on: boolean }>({
      id: "vault",
      defaults: () => ({ on: true }),
      validate: (_input, current) => current,
      secrets: { api_key: { label: "API key", required: true } },
      facts: () => ({ on: true, main: "Connected" })
    });
    const store = new MemoryStore();
    try {
      const first = await SettingsService.create({ store, secrets: keyed(), sections: [vault] });
      await first.update("vault", { secrets: { api_key: PASSWORD } });
      rmSync(path);
      mkdirSync(path);

      const settings = await SettingsService.create({ store, secrets: keyed(), sections: [vault] });
      const view = await settings.view();
      const way = view.secret_storage.message;

      expect(view.secret_storage.available).toBe(false);
      expect(way).toContain("LIP_SECRET_KEY");
      expect(view.sections["vault"]!.status.problem?.fix).toBe(way);
      await expect(settings.update("vault", { secrets: { api_key: PASSWORD } }))
        .rejects.toMatchObject({ status: 409, code: "secret_storage_unavailable", message: way });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
