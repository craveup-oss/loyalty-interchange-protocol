import type { AiProviderKind } from "./types.js";

export const AI_ANTHROPIC_ADDRESS = "https://api.anthropic.com";
export const AI_MISTRAL_ADDRESS = "https://api.mistral.ai";
/** Ollama's usual address. A llama.cpp server is reached by typing its own. */
export const AI_LOCAL_DEFAULT_ADDRESS = "http://localhost:11434";
export const AI_LM_STUDIO_DEFAULT_ADDRESS = "http://localhost:1234";

/** What the Settings screen needs to know about a provider. None of them has a preselected model. */
export interface AiProviderTraits {
  /** Where requests always go. An address the owner types is ignored. */
  fixedAddress?: string;
  /** Used while the owner leaves the address empty. */
  defaultAddress?: string;
  key: "required" | "optional" | "none";
  /** Only makes sense on the owner's own computer or network, so it is off where the operator's switch is off. */
  ownHardware: boolean;
  /** May use loopback and private addresses where the operator's switch is on. */
  ownNetwork: boolean;
  /** Whether "Thinking: Off" is passed on. Where it is not, the model decides for itself. */
  thinkingSwitch: boolean;
  /** Creativity as a sampling temperature. Absent where the provider sets its own; the wording of the request still changes. */
  temperature?: { precise: number; expressive: number };
}

const USUAL_TEMPERATURE = { precise: 0.2, expressive: 0.9 } as const;

export const AI_PROVIDER_TRAITS: Record<AiProviderKind, AiProviderTraits> = {
  local: { defaultAddress: AI_LOCAL_DEFAULT_ADDRESS, key: "none", ownHardware: true, ownNetwork: true, thinkingSwitch: true, temperature: USUAL_TEMPERATURE },
  "lm-studio": { defaultAddress: AI_LM_STUDIO_DEFAULT_ADDRESS, key: "optional", ownHardware: true, ownNetwork: true, thinkingSwitch: false, temperature: USUAL_TEMPERATURE },
  "openai-compatible": { key: "optional", ownHardware: false, ownNetwork: true, thinkingSwitch: true, temperature: USUAL_TEMPERATURE },
  anthropic: { fixedAddress: AI_ANTHROPIC_ADDRESS, key: "required", ownHardware: false, ownNetwork: false, thinkingSwitch: false },
  mistral: { fixedAddress: AI_MISTRAL_ADDRESS, key: "required", ownHardware: false, ownNetwork: false, thinkingSwitch: true, temperature: { precise: 0.1, expressive: 0.7 } }
};
