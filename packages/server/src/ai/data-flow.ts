import { aiBaseAddress, isOwnNetworkHost } from "./address.js";
import type { AiAddressSettings } from "./types.js";

export interface AiDataFlow {
  /** The host requests go to. Absent while the address cannot be used. */
  host?: string;
  staysOnOwnNetwork: boolean;
  /** One sentence saying where a draft request goes. */
  destination: string;
  leaves: string[];
  neverLeaves: string[];
}

const LEAVES = [
  "The guest's first name, how many times they have visited, how many days since their last visit, and the name of their reward and how close they are to it.",
  "Your restaurant's name, the tone you picked, your \"how we sound\" note, and any note you type for that message."
];

const NEVER_LEAVES = ["Guests' email addresses, phone numbers, birthdays and member numbers.", "The points ledger: purchases, points and redemptions."];

function destination(settings: AiAddressSettings, host: string, ownNetwork: boolean): string {
  if (ownNetwork) return `This stays on your own network. Drafts are written by the model at ${host}.`;
  if (settings.provider === "anthropic") return `Sent to Anthropic at ${host}, outside your network.`;
  if (settings.provider === "local") return `Sent to ${host}, outside your network, even though the local model is chosen.`;
  return `Sent to ${host}, outside your network.`;
}

/**
 * The lines to show the owner before they draft with AI, worked out from the provider and
 * address actually configured. Only a host that is plainly on the owner's own network is
 * described as staying there; anything else is named, whichever provider type is chosen.
 */
export function describeAiDataFlow(settings: AiAddressSettings): AiDataFlow {
  const keys =
    settings.provider === "local"
      ? "Your passwords and API keys. The local model needs no key and is sent none."
      : "Your passwords and API keys. The key for this AI service is sent only to that service, to sign in.";
  const lists = { leaves: [...LEAVES], neverLeaves: [...NEVER_LEAVES, keys] };
  let host: string;
  try {
    host = aiBaseAddress(settings).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return { staysOnOwnNetwork: false, destination: "Nothing is sent yet: the address in Settings is missing or cannot be used.", ...lists };
  }
  const staysOnOwnNetwork = settings.provider !== "anthropic" && isOwnNetworkHost(host);
  return { host, staysOnOwnNetwork, destination: destination(settings, host, staysOnOwnNetwork), ...lists };
}
