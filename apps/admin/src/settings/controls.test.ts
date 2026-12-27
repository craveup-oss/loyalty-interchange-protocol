import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChoiceCards, type Choice } from "./controls.js";
import { SettingsCanEdit } from "./page-context.js";
import { SecretField } from "./SecretField.js";
import type { SecretState, SecretStorage } from "./types.js";

const lookOnly = (element: ReactElement): string =>
  renderToStaticMarkup(createElement(SettingsCanEdit.Provider, { value: false }, element));

const count = (html: string, pattern: RegExp): number => html.match(pattern)?.length ?? 0;

describe("choice cards", () => {
  const choices: Array<Choice<"local" | "hosted">> = [
    { value: "local", name: "Local", kind: "On your hardware", sentence: "Runs on this server." },
    { value: "hosted", name: "Hosted", kind: "A provider", sentence: "Runs at a provider you choose." }
  ];
  const cards = (value: "local" | "hosted" | undefined): ReactElement =>
    createElement(ChoiceCards<"local" | "hosted">, { legend: "Where it runs", value, choices, onChange: () => undefined });

  it("is one named group of radio buttons, so the arrow keys move between the choices", () => {
    const html = renderToStaticMarkup(cards("hosted"));
    const names = [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map(([input]) => /name="([^"]+)"/.exec(input)?.[1]);

    expect(html).toMatch(/^<fieldset class="settings-choices"><legend>Where it runs<\/legend>/);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(1);
    expect(names[0]).toBeTruthy();
    expect(html).not.toContain("tabindex");
    expect(html).not.toContain("role=");
  });

  it("checks the chosen card only, and none before a choice is made", () => {
    const html = renderToStaticMarkup(cards("hosted"));

    expect(count(html, /<input[^>]*checked=""[^>]*>/g)).toBe(1);
    expect(html).toMatch(/<label class="chosen"><input[^>]*checked=""[^>]*value="hosted"/);
    expect(count(renderToStaticMarkup(cards(undefined)), /checked=""/g)).toBe(0);
  });

  it("names each choice by its label, kind and sentence", () => {
    const html = renderToStaticMarkup(cards("local"));

    expect(html).toContain("<strong>Local</strong><small>On your hardware</small><span>Runs on this server.</span></label>");
  });

  it("cannot be changed by someone who may only look", () => {
    expect(lookOnly(cards("local"))).toMatch(/^<fieldset class="settings-choices" disabled="">/);
    expect(renderToStaticMarkup(cards("local"))).not.toContain("disabled");
  });
});

describe("secret field", () => {
  const storage: SecretStorage = { available: true, source: "key_file" };
  const secret = (state: SecretState): ReactElement =>
    createElement(SecretField, { label: "API key", state, storage, onSave: async () => undefined });
  /** Every `for` on a label must name a control that is on the page. */
  const orphanLabels = (html: string): string[] =>
    [...html.matchAll(/<label for="([^"]+)"/g)].map(([, id]) => id!).filter((id) => !html.includes(` id="${id}"`));

  it("labels the password input while a value is being entered", () => {
    const html = renderToStaticMarkup(secret({ set: false }));
    const id = /<label for="([^"]+)">API key<\/label>/.exec(html)?.[1];

    expect(id).toBeTruthy();
    expect(html).toContain(`id="${id}"`);
    expect(html).toMatch(/<input[^>]*type="password"/);
    expect(html).toContain("Not saved yet.");
  });

  it("gives a saved value named buttons in a labelled group, and no label pointing at nothing", () => {
    const html = renderToStaticMarkup(secret({ set: true, last4: "9876" }));
    const labelId = /<span[^>]*id="([^"]+)"[^>]*>API key<\/span>/.exec(html)?.[1];

    expect(orphanLabels(html)).toEqual([]);
    expect(labelId).toBeTruthy();
    const group = /<div[^>]*role="group"[^>]*>/.exec(html)?.[0];
    expect(group).toContain(`aria-labelledby="${labelId}"`);
    expect(html).toContain('aria-label="Replace API key"');
    expect(html).toContain('aria-label="Remove API key"');
    expect(html).toContain("Saved. Ends in 9876.");
    expect(html).not.toContain("<input");
  });

  it("shows only the state to someone who may only look", () => {
    for (const state of [{ set: true }, { set: false }] as SecretState[]) {
      const html = lookOnly(secret(state));

      expect(orphanLabels(html)).toEqual([]);
      expect(html).not.toContain("<input");
      expect(html).not.toContain("<button");
      expect(html).toContain(state.set ? "Saved." : "Not saved yet.");
    }
  });
});
