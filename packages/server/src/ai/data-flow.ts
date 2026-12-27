import { aiBaseAddress, aiAddressOnOwnNetwork, type AiNetworkPolicy } from "./address.js";
import { AiError } from "./errors.js";
import { AI_PROVIDER_TRAITS } from "./traits.js";
import type { AiProviderKind, AiSettings } from "./types.js";

export interface AiDataFlow {
  /** The host requests go to. Absent while nothing can be sent. */
  host?: string;
  /**
   * Whether the address is on the owner's own machine or network. It says nothing about where
   * the writing is done: the software at that address may pass the request on.
   */
  addressOnOwnNetwork: boolean;
  /** One sentence saying where requests go. */
  destination: string;
  leaves: string[];
  neverLeaves: string[];
}

const DRAFT_LEAVES = [
  "For a guest message: the guest's first name, how many times they have visited, how many days since their last visit, and the name of their reward and how close they are to it.",
  "With it: your restaurant's name, the tone you picked, why the message is being written (for example, that the guest has not visited in a while), your \"how we sound\" note, and any note you type for that message."
];
const DAILY_NOTE_LEAVES =
  "For the daily note on Home: how many visits you had in the last 7 days and in the week before, and how many guests are close to a reward. No names, and nothing about any one guest.";

const NEVER_LEAVES = ["Guests' email addresses, phone numbers, birthdays and member numbers. They stay in your database.", "The points ledger: purchases, points and redemptions. It stays in your database."];

const KEY_LINES = {
  none: "Your passwords and API keys. The local model needs no key and is sent none.",
  optional: "Your passwords and API keys. A key you add for this AI service is sent only to that service, to sign in.",
  required: "Your passwords and API keys. The key for this AI service is sent only to that service, to sign in."
} as const;

const COMPANIES: Partial<Record<AiProviderKind, string>> = { anthropic: "Anthropic", mistral: "Mistral, a company in France," };

/** Ollama's own naming for models it runs on its servers, such as "gpt-oss:120b-cloud". */
const OLLAMA_CLOUD_MODEL = /[-:]cloud$/i;

function destination(provider: AiProviderKind, host: string, ownNetwork: boolean, model: string): string {
  if (ownNetwork && provider === "local" && OLLAMA_CLOUD_MODEL.test(model)) {
    return `Sent to the address you gave, ${host}. Ollama runs models with "cloud" in the name on its own servers, so this leaves your network.`;
  }
  if (ownNetwork) return `Sent to the address you gave, ${host}. This app cannot see what the software there does with it.`;
  const company = COMPANIES[provider];
  if (company !== undefined) return `Sent to ${company} at ${host}, outside your network.`;
  if (AI_PROVIDER_TRAITS[provider].ownHardware) return `Sent to ${host}, outside your network, even though a model on your own hardware is chosen.`;
  return `Sent to ${host}, outside your network.`;
}

/**
 * The lines for "Where your data goes", worked out from the provider and address actually
 * configured, the model chosen and what this server allows. Nothing is ever described as
 * staying on the owner's network: a server there can pass a request on, and this app cannot tell.
 */
export function describeAiDataFlow(settings: Pick<AiSettings, "provider" | "address" | "model" | "dailyNoteWithAi">, policy: AiNetworkPolicy = {}): AiDataFlow {
  const lists = {
    leaves: [...DRAFT_LEAVES, ...(settings.dailyNoteWithAi === true ? [DAILY_NOTE_LEAVES] : [])],
    neverLeaves: [...NEVER_LEAVES, KEY_LINES[AI_PROVIDER_TRAITS[settings.provider].key]]
  };
  let host: string;
  try {
    host = aiBaseAddress(settings, policy).hostname.replace(/^\[|\]$/g, "");
  } catch (error) {
    const switchedOff = error instanceof AiError && error.kind === "local_off";
    return {
      addressOnOwnNetwork: false,
      destination: switchedOff
        ? "Nothing is sent: models on your own computer or network are switched off on this server."
        : "Nothing is sent yet: the address in Settings is missing or cannot be used.",
      ...lists
    };
  }
  const addressOnOwnNetwork = aiAddressOnOwnNetwork(settings);
  return { host, addressOnOwnNetwork, destination: destination(settings.provider, host, addressOnOwnNetwork, settings.model?.trim() ?? ""), ...lists };
}
