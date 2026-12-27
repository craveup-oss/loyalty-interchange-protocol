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
    reload(next: SettingsView): HeldSettings {
      held = reloadedSettings(held, next, ++clock);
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

    it("drops an answer that was asked for before the restore, however high its revision", () => {
      const tab = page(before);
      const early = tab.send();
      tab.arrive("about", tab.send(), { revision: 11, section: section({ check_daily: false }) });

      const held = tab.arrive("email", early, { revision: 51, section: section({ from: "gone@example.test" }) });

      expect(held.view.sections["email"]).toBe(loaded.sections["email"]);
      expect(held.view.revision).toBe(11);
    });

    it("notices the restore when the page is loaded again", () => {
      const tab = page(before);
      const early = tab.send();

      tab.reload({ ...loaded, revision: 10, sections: { ...loaded.sections, about: section({ check_daily: false }) } });
      const held = tab.arrive("about", early, { revision: 51, section: section({ check_daily: true }) });

      expect(held.view.sections["about"]!.values).toEqual({ check_daily: false });
      expect(held.view.revision).toBe(10);
    });

    it("loads again without forgetting a restore it saw", () => {
      const tab = page(before);
      const early = tab.send();
      tab.arrive("about", tab.send(), { revision: 11, section: section({ check_daily: false }) });

      tab.reload({ ...loaded, revision: 11, sections: { ...loaded.sections, about: section({ check_daily: false }) } });
      const held = tab.arrive("about", early, { revision: 51, section: section({ check_daily: true }) });

      expect(held.view.sections["about"]!.values).toEqual({ check_daily: false });
      expect(reloadedSettings(undefined, loaded, 4).view).toBe(loaded);
    });
  });
});
