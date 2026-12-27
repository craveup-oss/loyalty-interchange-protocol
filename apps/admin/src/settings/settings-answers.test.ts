import { describe, expect, it } from "vitest";
import { applySectionAnswer, heldSettings, reloadedSettings, type HeldSettings, type SectionAnswer } from "./settings-answers.js";
import type { SectionView, SettingsView } from "./types.js";

const section = (values: Record<string, unknown>): SectionView =>
  ({ values, secrets: {}, status: { tone: "on", main: "On" } });

const loaded: SettingsView = {
  revision: 1,
  can_edit: true,
  secret_storage: { available: true, source: "key_file" },
  sections: { about: section({ check_daily: true }), email: section({ from: "" }) }
};

/** Each request in the order it was sent; answers arrive in the order the test applies them. */
function page(view: SettingsView) {
  let clock = 0;
  let held = heldSettings(view);
  return {
    send: (): number => ++clock,
    arrive(id: string, sent: number, answer: SectionAnswer): HeldSettings {
      held = applySectionAnswer(held, id, answer, { sent, arrived: ++clock });
      return held;
    },
    reload(sent: number, next: SettingsView): HeldSettings {
      held = reloadedSettings(held, next, { sent, arrived: ++clock });
      return held;
    },
    held: (): HeldSettings => held
  };
}

describe("answers to saves on the Settings page", () => {
  it("shows a section as its newest answer has it", () => {
    const held = applySectionAnswer(heldSettings(loaded), "about", { revision: 2, section: section({ check_daily: false }) }, { sent: 1, arrived: 2 });

    expect(held.view.revision).toBe(2);
    expect(held.view.sections["about"]!.values).toEqual({ check_daily: false });
    expect(held.view.sections["email"]).toBe(loaded.sections["email"]);
    expect(held.view.can_edit).toBe(true);
  });

  it("ignores an older save's answer that arrives after a newer one", () => {
    const off = { revision: 2, section: section({ check_daily: false }) };
    const on = { revision: 3, section: section({ check_daily: true }) };

    const reversed = page(loaded);
    const [first, second] = [reversed.send(), reversed.send()];
    reversed.arrive("about", second, on);
    const newestFirst = reversed.arrive("about", first, off);
    const ordered = page(loaded);
    const [third, fourth] = [ordered.send(), ordered.send()];
    ordered.arrive("about", third, off);
    const inOrder = ordered.arrive("about", fourth, on);

    expect(newestFirst.view).toEqual(inOrder.view);
    expect(newestFirst.view.sections["about"]!.values).toEqual({ check_daily: true });
    expect(newestFirst.view.revision).toBe(3);
  });

  it("ignores an answer older than the page was loaded at", () => {
    const held = heldSettings({ ...loaded, revision: 5 });

    expect(applySectionAnswer(held, "about", { revision: 4, section: section({ check_daily: false }) }, { sent: -1, arrived: 1 })).toBe(held);
  });

  it("keeps a section's own newest answer when another section was saved later", () => {
    const start = heldSettings(loaded);
    const email = { revision: 3, section: section({ from: "hello@example.test" }) };
    const about = { revision: 2, section: section({ check_daily: false }) };

    const held = applySectionAnswer(applySectionAnswer(start, "email", email, { sent: 2, arrived: 3 }), "about", about, { sent: 1, arrived: 4 });

    expect(held.view.sections["about"]!.values).toEqual({ check_daily: false });
    expect(held.view.sections["email"]!.values).toEqual({ from: "hello@example.test" });
    expect(held.view.revision).toBe(3);
  });

  it("takes an answer at the revision already shown, such as an action that saved nothing", () => {
    const held = applySectionAnswer(heldSettings(loaded), "about", { revision: 1, section: section({ check_daily: true, seen: 1 }) }, { sent: 1, arrived: 2 });

    expect(held.view.sections["about"]!.values).toEqual({ check_daily: true, seen: 1 });
  });

  describe("after a backup was restored, so the server counts from a lower revision", () => {
    const before = { ...loaded, revision: 50 };

    it("shows the answer to a save made afterwards, and says the rest must be read again", () => {
      const tab = page(before);

      const held = tab.arrive("about", tab.send(), { revision: 11, section: section({ check_daily: false }) });

      expect(held.view.sections["about"]!.values).toEqual({ check_daily: false });
      expect(held.view.revision).toBe(11);
      expect(held.rewoundAt).toBeGreaterThan(0);
      expect(heldSettings(before).rewoundAt).toBe(0);
    });

    it("keeps the newest of two saves whose answers arrive reversed", () => {
      const tab = page(before);
      const [off, on] = [tab.send(), tab.send()];

      tab.arrive("about", on, { revision: 12, section: section({ check_daily: true, saved: "second" }) });
      const held = tab.arrive("about", off, { revision: 11, section: section({ check_daily: false, saved: "first" }) });

      expect(held.view.sections["about"]!.values).toEqual({ check_daily: true, saved: "second" });
      expect(held.view.revision).toBe(12);
    });

    it("keeps following saves made after it, in any section", () => {
      const tab = page(before);
      tab.arrive("about", tab.send(), { revision: 11, section: section({ check_daily: false }) });
      const rewound = tab.held().rewoundAt;

      tab.arrive("email", tab.send(), { revision: 12, section: section({ from: "hello@example.test" }) });
      const held = tab.arrive("about", tab.send(), { revision: 13, section: section({ check_daily: true }) });

      expect(held.view.sections["email"]!.values).toEqual({ from: "hello@example.test" });
      expect(held.view.sections["about"]!.values).toEqual({ check_daily: true });
      expect(held.view.revision).toBe(13);
      expect(held.rewoundAt).toBe(rewound);
    });

    it("shows two saves answered in the order they were made", () => {
      const tab = page(before);
      const [off, on] = [tab.send(), tab.send()];

      tab.arrive("about", off, { revision: 11, section: section({ check_daily: false, saved: "first" }) });
      const held = tab.arrive("about", on, { revision: 12, section: section({ check_daily: true, saved: "second" }) });

      expect(held.view.sections["about"]!.values).toEqual({ check_daily: true, saved: "second" });
      expect(held.view.revision).toBe(12);
    });

    it("shows a save to another section that was made before the first answer came back", () => {
      const tab = page(before);
      const [email, about] = [tab.send(), tab.send()];
      tab.arrive("about", about, { revision: 12, section: section({ check_daily: false }) });
      const rewound = tab.held().rewoundAt;

      const held = tab.arrive("email", email, { revision: 11, section: section({ from: "hello@example.test" }) });

      expect(held.view.sections["email"]!.values).toEqual({ from: "hello@example.test" });
      expect(held.view.sections["about"]!.values).toEqual({ check_daily: false });
      expect(held.view.revision).toBe(12);
      expect(held.rewoundAt).toBe(rewound);
    });

    it("notices the restore when the page is loaded again, and a second restore after it", () => {
      const tab = page(before);

      const reloaded = tab.reload(tab.send(), { ...loaded, revision: 10, sections: { ...loaded.sections, about: section({ check_daily: false }) } });
      expect(reloaded.view.sections["about"]!.values).toEqual({ check_daily: false });
      expect(reloaded.view.revision).toBe(10);
      expect(reloaded.rewoundAt).toBeGreaterThan(0);

      const again = tab.arrive("about", tab.send(), { revision: 4, section: section({ check_daily: true }) });
      expect(again.view.revision).toBe(4);
      expect(again.rewoundAt).toBeGreaterThan(reloaded.rewoundAt);
    });

    it("reads everything again without undoing a save answered meanwhile", () => {
      const tab = page(before);
      tab.arrive("about", tab.send(), { revision: 11, section: section({ check_daily: false }) });
      const rewound = tab.held().rewoundAt;
      const reading = tab.send();
      tab.arrive("about", tab.send(), { revision: 12, section: section({ check_daily: true }) });

      const held = tab.reload(reading, { ...loaded, revision: 11, sections: { about: section({ check_daily: false }), email: section({ from: "restored@example.test" }) } });

      expect(held.view.sections["about"]!.values).toEqual({ check_daily: true });
      expect(held.view.sections["email"]!.values).toEqual({ from: "restored@example.test" });
      expect(held.view.revision).toBe(12);
      expect(held.rewoundAt).toBe(rewound);
      expect(held.applied).toEqual({ about: { revision: 12, at: 5 }, email: { revision: 11, at: 6 } });
    });
  });

  describe("reading everything again", () => {
    it("neither undoes a save answered while it was on its way nor takes it for a restore", () => {
      const tab = page({ ...loaded, revision: 10 });
      const reading = tab.send();
      tab.arrive("about", tab.send(), { revision: 12, section: section({ check_daily: false }) });

      const held = tab.reload(reading, { ...loaded, revision: 11, can_edit: false });

      expect(held.view.sections["about"]!.values).toEqual({ check_daily: false });
      expect(held.view.revision).toBe(12);
      expect(held.view.can_edit).toBe(false);
      expect(held.rewoundAt).toBe(0);
    });

    it("shows what the server has now, without sections it no longer has", () => {
      const tab = page(loaded);

      const held = tab.reload(tab.send(), { ...loaded, revision: 3, sections: { about: section({ check_daily: false }) } });

      expect(held.view.sections).toEqual({ about: section({ check_daily: false }) });
      expect(held.applied).toEqual({ about: { revision: 3, at: 2 } });
      expect(reloadedSettings(undefined, loaded, { sent: 1, arrived: 2 }).view).toBe(loaded);
    });
  });
});
