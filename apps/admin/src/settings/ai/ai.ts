import { formatNumber } from "../../format.js";
import { checkedLabel } from "../about.js";
import type { SecretState, SecretStorage, SectionChange, SectionView } from "../types.js";

export const AI_PROVIDERS = ["local", "lm-studio", "openai-compatible", "anthropic", "mistral"] as const;
export type AiProviderKind = (typeof AI_PROVIDERS)[number];
export type AiThinking = "automatic" | "off";
export type AiCreativity = "precise" | "balanced" | "expressive";

/** What the AI section stores, as far as the browser uses it. */
export interface AiValues {
  enabled: boolean;
  provider: AiProviderKind;
  address?: string;
  model?: string;
  thinking?: AiThinking;
  timeout_seconds?: number;
  creativity?: AiCreativity;
  only_promise_from_facts: boolean;
  monthly_request_limit?: number;
  guidance?: string;
}

/** "Where your data goes", worked out on the server from the real configuration. */
export interface AiFlow {
  host?: string;
  address_on_own_network: boolean;
  destination: string;
  leaves: string[];
  never_leaves: string[];
}

export interface AiCard {
  key: "required" | "optional" | "none";
  /** False where whoever runs the server has switched models on the owner's own network off. */
  available: boolean;
  thinking: boolean;
  /** Whether the owner types the address. Anthropic and Mistral have one each. */
  address: boolean;
  default_address?: string;
  default_timeout_seconds: number;
  flow: AiFlow;
}

export interface AiTest {
  ok: boolean;
  at: string;
  model?: string;
  seconds?: number;
  message?: string;
}

export interface AiUsageRow {
  period: string;
  task: "guest_draft" | "daily_note" | "connection_test";
  requests: number;
  failed: number;
  unsettled: number;
  input_tokens: number | "not_reported";
  output_tokens: number | "not_reported";
  unreported_requests: number;
}

export type AiUsage = { rows: AiUsageRow[]; this_month: number } | { unavailable: true };

export interface AiInfo {
  private_addresses: boolean;
  provider_name: string;
  cards: Record<AiProviderKind, AiCard>;
  flow: AiFlow;
  default_timeout_seconds: number;
  missing: string[];
  test?: AiTest;
  /** Changes whenever anything that shapes a request changes. */
  stamp: string;
  /** Changes when the model list could be different: another service, address or key. */
  list_for: string;
  guidance: { built_in: string; limit: number; fixed_rules: string[]; promise_rule: string };
  usage: AiUsage;
}

export interface AiSample {
  subject: string;
  body: string;
  mentions: string[];
  notice: string;
  stamp: string;
  restaurant: string;
  guest: { first_name: string; visits: number; days_since_last_visit: number; reward: string; reward_remaining: number; reward_unit: string };
}

export const AI_DATA_GUIDE_URL = "https://github.com/craveup-oss/openregulars/blob/main/docs/ai-drafting.md";

const NAMES: Record<AiProviderKind, string> = {
  local: "Local model",
  "lm-studio": "LM Studio",
  "openai-compatible": "OpenAI-compatible",
  anthropic: "Anthropic",
  mistral: "Mistral"
};
const KINDS: Record<AiProviderKind, string> = {
  local: "On your hardware",
  "lm-studio": "On your hardware",
  "openai-compatible": "Hosted or yours",
  anthropic: "Hosted",
  mistral: "Hosted in the EU"
};
const SENTENCES: Record<AiProviderKind, string> = {
  local: "A model running on a computer of yours, through Ollama or llama.cpp. No key and no account.",
  "lm-studio": "A model you loaded in LM Studio, on this computer or another one on your network.",
  "openai-compatible": "Any server that speaks the OpenAI API, on the internet or on your own network. You type its address.",
  anthropic: "Claude models from Anthropic, with your own API key.",
  mistral: "Mistral's models, run in the European Union, with your own API key."
};
export const LOCAL_OFF_SENTENCE = "Switched off by whoever runs this server, so it cannot reach a model on your own computer or network.";
export const LOCAL_OFF_WHY =
  "Models on your own computer or network are switched off on this server (LIP_AI_PRIVATE_ADDRESSES). That is the safe choice for a server other people share, because it keeps the server from reaching into anyone's private network. On a server you run yourself, whoever set it up can switch it on.";

/** Under a card's name: where the writing is sent. An OpenAI-compatible server follows its typed address. */
export function whereItRuns(provider: AiProviderKind, chosen: boolean, flow: AiFlow): string {
  if (provider !== "openai-compatible" || !chosen) return KINDS[provider];
  if (flow.address_on_own_network) return "On your network";
  return flow.host === undefined ? KINDS[provider] : "Hosted";
}

export interface ProviderChoice {
  value: AiProviderKind;
  name: string;
  kind: string;
  sentence: string;
  available: boolean;
}

export function providerChoices(info: AiInfo, chosen: AiProviderKind, flow: AiFlow): ProviderChoice[] {
  return AI_PROVIDERS.map((value) => {
    const available = info.cards[value].available;
    return { value, name: NAMES[value], kind: whereItRuns(value, value === chosen, flow), sentence: available ? SENTENCES[value] : LOCAL_OFF_SENTENCE, available };
  });
}

const ADDRESS_PROBLEM = "Start with http:// or https://, then the server's name or number, such as http://localhost:11434. Leave out any user name or password.";

/** Why what was typed cannot be an address, or undefined. Whether this server may use it is the server's answer. */
export function addressProblem(typed: string): string | undefined {
  const text = typed.trim();
  if (text === "") return undefined;
  let url: URL | undefined;
  try {
    url = new URL(text);
  } catch {
    url = undefined;
  }
  const usable = url !== undefined && /^https?:\/\/[^/]/i.test(text) && url.hostname !== "" && url.username === "" && url.password === "";
  return usable ? undefined : ADDRESS_PROBLEM;
}

/** Half-typed text waits for the owner to leave the field. */
export const addressReadyToSave = (typed: string): boolean => addressProblem(typed) === undefined;

export interface KeyState {
  /** "none": no key exists for this card. "enter": a field. "saved": Replace and Remove. "look": the state only. */
  mode: "none" | "enter" | "saved" | "look";
  line: string;
}

export function keyState(card: AiCard, state: SecretState, storage: SecretStorage, canEdit: boolean): KeyState {
  if (card.key === "none") return { mode: "none", line: "Not needed for a local model. None is sent." };
  if (!storage.available) return { mode: "look", line: storage.message ?? "Keys cannot be saved on this server yet." };
  if (state.unreadable) return { mode: canEdit ? "enter" : "look", line: "OpenRegulars can no longer read the saved key. Enter it again." };
  if (state.set) return { mode: canEdit ? "saved" : "look", line: state.last4 ? `Saved. Ends in ${state.last4}.` : "Saved." };
  if (!canEdit) return { mode: "look", line: "Not saved yet." };
  return {
    mode: "enter",
    line: card.key === "required"
      ? "This service needs a key. It is saved encrypted and never shown again."
      : "Only if your server asks for one. It is saved encrypted and never shown again."
  };
}

/** True when a save removed the key although the owner did not ask it to: it belonged somewhere else. */
export function keyWasDropped(before: SectionView, after: SectionView, change: SectionChange): boolean {
  return before.secrets["api_key"]?.set === true && after.secrets["api_key"]?.set !== true && change.secrets?.["api_key"] === undefined;
}

export const KEY_DROPPED_NOTE = "The saved API key was removed, because it was entered for a different service or address. Add the key for this one.";

export function thinkingHelper(mode: AiThinking | undefined): string {
  return mode === "off"
    ? "The model is asked to answer straight away. Faster, and usually enough for a short message."
    : "The model decides whether to think first. Answers can take longer on a slower computer.";
}

export function timeoutHelper(defaultSeconds: number): string {
  return defaultSeconds > 60
    ? `Leave empty to wait up to ${defaultSeconds} seconds, which gives a model on your own hardware time to load. From 5 to 600.`
    : `Leave empty to wait up to ${defaultSeconds} seconds. From 5 to 600.`;
}

export interface TestLine {
  tone: "none" | "good" | "bad";
  text: string;
}

export function testLine(test: AiTest | undefined, now: Date): TestLine {
  if (!test) return { tone: "none", text: "Not tested since your last change." };
  const when = checkedLabel(test.at, now);
  if (!test.ok) return { tone: "bad", text: `Not working. ${test.message ?? "The test failed."} Tested ${when}.` };
  const seconds = test.seconds ?? 0;
  const took = seconds < 1 ? "under a second" : `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  return { tone: "good", text: `Working. ${test.model ?? "The model"} answered in ${took}, ${when}.` };
}

export interface ModelOption {
  id: string;
  label: string;
}

/** The choices for the model list. The saved model is always one of them. */
export function modelOptions(listed: Array<{ id: string; name: string }> | undefined, saved: string | undefined): ModelOption[] {
  const options = (listed ?? []).map(({ id, name }) => ({ id, label: name === id ? id : `${name} (${id})` }));
  if (!saved || options.some(({ id }) => id === saved)) return options;
  return [{ id: saved, label: listed ? `${saved} (not in the list)` : saved }, ...options];
}

export function sampleIsCurrent(sample: Pick<AiSample, "stamp">, info: AiInfo): boolean {
  return sample.stamp === info.stamp;
}

/** Only ever a list of what was found. An empty list says nothing: it is not a finding. */
export function mentionsLine(mentions: string[]): string | undefined {
  return mentions.length === 0 ? undefined : `Worth a second look: ${mentions.map((phrase) => `“${phrase}”`).join(", ")}.`;
}

const TASKS: Record<AiUsageRow["task"], string> = { guest_draft: "Guest messages", daily_note: "Daily note", connection_test: "Tests and samples" };
const month = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const tokens = (count: number | "not_reported"): string => (count === "not_reported" ? "not reported" : formatNumber(count));

export interface UsageLine {
  key: string;
  month: string;
  what: string;
  requests: string;
  detail: string;
  tokensIn: string;
  tokensOut: string;
  tokensNote: string;
}

/** One line per task and month, or undefined when usage could not be read. */
export function usageLines(usage: AiUsage): UsageLine[] | undefined {
  if ("unavailable" in usage) return undefined;
  return usage.rows.map((row) => {
    const someReported = row.input_tokens !== "not_reported" || row.output_tokens !== "not_reported";
    return {
      key: `${row.period}|${row.task}`,
      month: month.format(new Date(`${row.period}-01T00:00:00.000Z`)),
      what: TASKS[row.task],
      requests: formatNumber(row.requests),
      detail: [
        row.failed > 0 ? `${formatNumber(row.failed)} failed` : "",
        row.unsettled > 0 ? `${formatNumber(row.unsettled)} with no result recorded` : ""
      ].filter(Boolean).join(", "),
      tokensIn: tokens(row.input_tokens),
      tokensOut: tokens(row.output_tokens),
      tokensNote: someReported && row.unreported_requests > 0
        ? `${formatNumber(row.unreported_requests)} ${row.unreported_requests === 1 ? "request" : "requests"} did not report tokens`
        : ""
    };
  });
}

/** Whether the address field shows text that is not saved and will not be sent as it stands. */
export function addressIsHeld({ text, saved, problem, typing }: { text: string; saved: string; problem: string; typing: boolean }): boolean {
  return !typing && problem !== "" && text.trim() !== saved.trim();
}

/** Whether the key field shows a typed key the server or this screen refused to save. Saving or clearing it ends that. */
export function keyIsHeld({ text, entering, phase }: { text: string; entering: boolean; phase: string }): boolean {
  return entering && text.trim() !== "" && phase === "failed";
}

/** The first line of "Where your data goes". Off never means nothing is sent: the list and the test still ask the service. */
export function whereLine(enabled: boolean, flow: AiFlow): string {
  if (enabled) return flow.destination;
  const off = "AI is off, so no guest message is written or sent.";
  return flow.host === undefined ? `${off} It also has no address it can use yet.` : `${off} When it is on: ${flow.destination}`;
}

export const SIDE_CLICKS_NOTE = "“Try it” sends the same kind of details for a made-up guest, never a real one. Getting the list of models and “Test connection” send nothing about your guests or your restaurant, and they work while AI is off too. If you saved an API key, it goes with each of them to sign in.";

export function aiNote(section: SectionView): string {
  const values = section.values as unknown as AiValues;
  return values.enabled ? (section.info as unknown as AiInfo | undefined)?.provider_name ?? "On" : "Off";
}
