import { describe, expect, it } from "vitest";
import {
  addressProblem,
  addressReadyToSave,
  aiNote,
  keyState,
  keyWasDropped,
  mentionsLine,
  modelOptions,
  providerChoices,
  sampleIsCurrent,
  testLine,
  thinkingHelper,
  timeoutHelper,
  usageLines,
  whereItRuns,
  addressIsHeld,
  keyIsHeld,
  whereLine,
  SIDE_CLICKS_NOTE,
  type AiCard,
  type AiFlow,
  type AiInfo
} from "./ai.js";
import type { SectionView } from "../types.js";

const flow = (own = false): AiFlow => ({ address_on_own_network: own, destination: "Sent somewhere.", leaves: [], never_leaves: [] });
const card = (more: Partial<AiCard> = {}): AiCard => ({ key: "none", available: true, thinking: true, address: true, default_timeout_seconds: 180, flow: flow(true), ...more });
const info = (more: Partial<AiInfo> = {}): AiInfo => ({
  private_addresses: true,
  provider_name: "Local model",
  cards: {
    local: card(),
    "lm-studio": card({ key: "optional" }),
    "openai-compatible": card({ key: "optional", flow: flow() }),
    anthropic: card({ key: "required", thinking: false, address: false, default_timeout_seconds: 60, flow: flow() }),
    mistral: card({ key: "required", address: false, default_timeout_seconds: 60, flow: flow() })
  },
  flow: flow(true),
  default_timeout_seconds: 180,
  missing: [],
  stamp: "stamp-1",
  list_for: "list-one",
  guidance: { built_in: "Warm and short.", limit: 2000, fixed_rules: [], promise_rule: "" },
  usage: { rows: [], this_month: 0 },
  ...more
});
const storage = { available: true, source: "environment" };
const NOW = new Date(2026, 11, 27, 15, 4);

describe("the provider cards", () => {
  it("are five, in the server's order, each saying where it runs", () => {
    const choices = providerChoices(info(), "local", flow(true));
    expect(choices.map(({ value, name, kind }) => [value, name, kind])).toEqual([
      ["local", "Local model", "On your hardware"],
      ["lm-studio", "LM Studio", "On your hardware"],
      ["openai-compatible", "OpenAI-compatible", "Hosted or yours"],
      ["anthropic", "Anthropic", "Hosted"],
      ["mistral", "Mistral", "Hosted in the EU"]
    ]);
    expect(choices.every(({ available, sentence }) => available && sentence.length > 20)).toBe(true);
  });

  it("follow the typed address for an OpenAI-compatible server", () => {
    expect(whereItRuns("openai-compatible", true, flow(true))).toBe("On your network");
    expect(whereItRuns("openai-compatible", true, { ...flow(), host: "ai.example.test" })).toBe("Hosted");
    expect(whereItRuns("openai-compatible", true, flow())).toBe("Hosted or yours");
    expect(whereItRuns("openai-compatible", false, flow(true))).toBe("Hosted or yours");
  });

  it("say that local cards are switched off, and why, where the server does not allow them", () => {
    const off = info({ private_addresses: false, cards: { ...info().cards, local: card({ available: false }), "lm-studio": card({ available: false }) } });
    const choices = providerChoices(off, "anthropic", flow());
    expect(choices.filter(({ available }) => !available).map(({ value }) => value)).toEqual(["local", "lm-studio"]);
    expect(choices[0]!.sentence).toBe("Switched off by whoever runs this server, so it cannot reach a model on your own computer or network.");
    expect(choices[2]!.sentence).toContain("on the internet");
  });
});

describe("the address", () => {
  it("is only called wrong when it could not be a web address", () => {
    expect(addressProblem("")).toBeUndefined();
    expect(addressProblem("http://localhost:11434")).toBeUndefined();
    expect(addressProblem("https://ai.example.test/v1")).toBeUndefined();
    for (const typed of ["localhost:11434", "ai.example.test", "ftp://ai.example.test", "http://", "https://owner:pw@ai.example.test"]) {
      expect(addressProblem(typed), typed).toBe("Start with http:// or https://, then the server's name or number, such as http://localhost:11434. Leave out any user name or password.");
    }
  });

  it("saves after a pause only once it reads as a whole address", () => {
    expect(addressReadyToSave("")).toBe(true);
    expect(addressReadyToSave("http://localhost:11434")).toBe(true);
    expect(addressReadyToSave("http://")).toBe(false);
    expect(addressReadyToSave("local")).toBe(false);
  });
});

describe("the key", () => {
  it("says none is needed for a local model", () => {
    expect(keyState(card(), { set: false }, storage, true)).toEqual({ mode: "none", line: "Not needed for a local model. None is sent." });
  });

  it("shows the last four characters with Replace, or asks for it", () => {
    expect(keyState(card({ key: "required" }), { set: true, last4: "4321" }, storage, true)).toEqual({ mode: "saved", line: "Saved. Ends in 4321." });
    expect(keyState(card({ key: "required" }), { set: false }, storage, true)).toEqual({ mode: "enter", line: "This service needs a key. It is saved encrypted and never shown again." });
    expect(keyState(card({ key: "optional" }), { set: false }, storage, true)).toEqual({ mode: "enter", line: "Only if your server asks for one. It is saved encrypted and never shown again." });
  });

  it("says when the saved key can no longer be read, or cannot be saved here", () => {
    expect(keyState(card({ key: "required" }), { set: false, unreadable: true }, storage, true))
      .toEqual({ mode: "enter", line: "OpenRegulars can no longer read the saved key. Enter it again." });
    expect(keyState(card({ key: "required" }), { set: false }, { available: false, source: "none", message: "Set a secret key on the server first." }, true))
      .toEqual({ mode: "look", line: "Set a secret key on the server first." });
  });

  it("only shows its state to someone who may not change it", () => {
    expect(keyState(card({ key: "required" }), { set: true }, storage, false)).toEqual({ mode: "look", line: "Saved." });
    expect(keyState(card({ key: "required" }), { set: false }, storage, false)).toEqual({ mode: "look", line: "Not saved yet." });
  });

  it("notices a save that dropped the key without being asked to", () => {
    const view = (set: boolean) => ({ secrets: { api_key: { set } } }) as unknown as SectionView;
    expect(keyWasDropped(view(true), view(false), { values: { address: "https://other.example.test" } })).toBe(true);
    expect(keyWasDropped(view(true), view(false), { secrets: { api_key: null } })).toBe(false);
    expect(keyWasDropped(view(true), view(true), { values: { model: "x" } })).toBe(false);
    expect(keyWasDropped(view(false), view(false), { values: { provider: "mistral" } })).toBe(false);
  });
});

describe("helper sentences that follow the choice", () => {
  it("change with Thinking", () => {
    expect(thinkingHelper("automatic")).not.toBe(thinkingHelper("off"));
    expect(thinkingHelper(undefined)).toBe(thinkingHelper("automatic"));
  });

  it("show the timeout the chosen card uses when the box is empty", () => {
    expect(timeoutHelper(180)).toBe("Leave empty to wait up to 180 seconds, which gives a model on your own hardware time to load. From 5 to 600.");
    expect(timeoutHelper(60)).toBe("Leave empty to wait up to 60 seconds. From 5 to 600.");
  });
});

describe("the last connection test", () => {
  it("is one line that is clearly good or bad, with model, seconds and when", () => {
    expect(testLine(undefined, NOW)).toEqual({ tone: "none", text: "Not tested since your last change." });
    expect(testLine({ ok: true, at: new Date(2026, 11, 27, 14, 58).toISOString(), model: "gemma4", seconds: 1.2 }, NOW))
      .toEqual({ tone: "good", text: "Working. gemma4 answered in 1.2 seconds, today at 2:58 PM." });
    expect(testLine({ ok: true, at: new Date(2026, 11, 27, 14, 58).toISOString(), model: "gemma4", seconds: 0 }, NOW).text)
      .toBe("Working. gemma4 answered in under a second, today at 2:58 PM.");
    expect(testLine({ ok: true, at: new Date(2026, 11, 26, 9, 0).toISOString(), model: "gemma4", seconds: 1 }, NOW).text)
      .toBe("Working. gemma4 answered in 1 second, yesterday at 9:00 AM.");
    expect(testLine({ ok: false, at: new Date(2026, 11, 27, 14, 58).toISOString(), message: "Could not reach the AI service." }, NOW))
      .toEqual({ tone: "bad", text: "Not working. Could not reach the AI service. Tested today at 2:58 PM." });
  });
});

describe("the model list", () => {
  it("always keeps the saved model selectable, listed or not", () => {
    const listed = [{ id: "gemma4", name: "Gemma 4" }, { id: "house-small", name: "house-small" }];
    expect(modelOptions(listed, "gemma4")).toEqual([{ id: "gemma4", label: "Gemma 4 (gemma4)" }, { id: "house-small", label: "house-small" }]);
    expect(modelOptions(listed, "typed-by-hand")).toEqual([
      { id: "typed-by-hand", label: "typed-by-hand (not in the list)" },
      { id: "gemma4", label: "Gemma 4 (gemma4)" },
      { id: "house-small", label: "house-small" }
    ]);
    expect(modelOptions(undefined, "gemma4")).toEqual([{ id: "gemma4", label: "gemma4" }]);
    expect(modelOptions(undefined, undefined)).toEqual([]);
  });
});

describe("Try it", () => {
  it("shows a sample only for the settings it was written with", () => {
    expect(sampleIsCurrent({ stamp: "stamp-1" }, info())).toBe(true);
    expect(sampleIsCurrent({ stamp: "stamp-0" }, info())).toBe(false);
  });

  it("lists what looks like an offer or a day, and says nothing at all when the list is empty", () => {
    expect(mentionsLine(["free", "friday"])).toBe("Worth a second look: “free”, “friday”.");
    expect(mentionsLine([])).toBeUndefined();
  });
});

describe("usage", () => {
  it("is by task and month, with tokens only when the provider reported them", () => {
    expect(usageLines({ rows: [
      { period: "2026-12", task: "connection_test", requests: 3, failed: 1, unsettled: 0, input_tokens: 240, output_tokens: 60, unreported_requests: 1 },
      { period: "2026-12", task: "guest_draft", requests: 1200, failed: 0, unsettled: 2, input_tokens: "not_reported", output_tokens: "not_reported", unreported_requests: 1200 },
      { period: "2026-11", task: "daily_note", requests: 1, failed: 0, unsettled: 0, input_tokens: 1500, output_tokens: 9, unreported_requests: 0 }
    ], this_month: 1203 })).toEqual([
      { key: "2026-12|connection_test", month: "December 2026", what: "Tests and samples", requests: "3", detail: "1 failed", tokensIn: "240", tokensOut: "60", tokensNote: "1 request did not report tokens" },
      { key: "2026-12|guest_draft", month: "December 2026", what: "Guest messages", requests: "1,200", detail: "2 with no result recorded", tokensIn: "not reported", tokensOut: "not reported", tokensNote: "" },
      { key: "2026-11|daily_note", month: "November 2026", what: "Daily note", requests: "1", detail: "", tokensIn: "1,500", tokensOut: "9", tokensNote: "" }
    ]);
    expect(usageLines({ unavailable: true })).toBeUndefined();
  });
});

describe("the note in the section list", () => {
  it("is the chosen service, or Off", () => {
    const view = (enabled: boolean) => ({ values: { enabled, provider: "mistral" }, info: info({ provider_name: "Mistral" }) }) as unknown as SectionView;
    expect(aiNote(view(true))).toBe("Mistral");
    expect(aiNote(view(false))).toBe("Off");
  });
});

describe("where your data goes", () => {
  const sent = { ...flow(), host: "ai.example.test", destination: "Sent to ai.example.test, outside your network." };
  const nowhere = { ...flow(), destination: "Nothing is sent yet: the address in Settings is missing or cannot be used." };

  it("is the server's own sentence while AI is on", () => {
    expect(whereLine(true, sent)).toBe("Sent to ai.example.test, outside your network.");
    expect(whereLine(true, nowhere)).toBe("Nothing is sent yet: the address in Settings is missing or cannot be used.");
  });

  it("never says nothing is sent while AI is off, because the list and the test still ask the service", () => {
    expect(whereLine(false, sent)).toBe("AI is off, so no guest message is written or sent. When it is on: Sent to ai.example.test, outside your network.");
    expect(whereLine(false, nowhere)).toBe("AI is off, so no guest message is written or sent. It also has no address it can use yet.");
    expect(whereLine(false, sent)).not.toContain("nothing is sent");
    expect(SIDE_CLICKS_NOTE).toContain("the list of models");
    expect(SIDE_CLICKS_NOTE).toContain("while AI is off");
  });
});

describe("text that stays on screen unsaved", () => {
  it("is an address that cannot be read or was refused, until it is corrected, cleared or the same as what is saved", () => {
    const problem = "Start with http:// or https://";
    expect(addressIsHeld({ text: "ai.example", saved: "", problem, typing: false })).toBe(true);
    expect(addressIsHeld({ text: "https://ai.example.test/v1", saved: "https://old.example.test/v1", problem: "Could not save. That address cannot be used.", typing: false })).toBe(true);
    // Being corrected: the field says it is typing instead.
    expect(addressIsHeld({ text: "https://ai.example", saved: "", problem: "", typing: true })).toBe(false);
    expect(addressIsHeld({ text: "https://ai.example.test/v1", saved: "https://ai.example.test/v1", problem: "", typing: false })).toBe(false);
    expect(addressIsHeld({ text: " https://ai.example.test/v1 ", saved: "https://ai.example.test/v1", problem, typing: false })).toBe(false);
    expect(addressIsHeld({ text: "", saved: "", problem: "", typing: false })).toBe(false);
  });

  it("is a typed key that was refused, until it is saved or cleared", () => {
    expect(keyIsHeld({ text: "a-key", entering: true, phase: "failed" })).toBe(true);
    expect(keyIsHeld({ text: "a-key", entering: true, phase: "idle" })).toBe(false);
    expect(keyIsHeld({ text: "a-key", entering: true, phase: "saving" })).toBe(false);
    expect(keyIsHeld({ text: "", entering: true, phase: "failed" })).toBe(false);
    expect(keyIsHeld({ text: "  ", entering: true, phase: "failed" })).toBe(false);
    expect(keyIsHeld({ text: "a-key", entering: false, phase: "failed" })).toBe(false);
  });
});
