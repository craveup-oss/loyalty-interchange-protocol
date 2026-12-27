import type { TSchema } from "@sinclair/typebox";
import type { OutboundAddressResolver } from "../outbound-url.js";
import type { AiErrorKind } from "./errors.js";

/** In the order the Settings screen shows them. */
export const AI_PROVIDER_KINDS = ["local", "lm-studio", "openai-compatible", "anthropic", "mistral"] as const;
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number];

export const AI_THINKING_MODES = ["automatic", "off"] as const;
export type AiThinking = (typeof AI_THINKING_MODES)[number];

/** From close to the facts to more expressive. It changes wording, never facts. */
export const AI_CREATIVITY_STEPS = ["precise", "balanced", "expressive"] as const;
export type AiCreativity = (typeof AI_CREATIVITY_STEPS)[number];

/** The outcome of the last "Test connection", kept with what was tested. It holds nothing a provider said: the model is the one asked for. */
export interface AiSavedTest {
  /** A SHA-256 of what was tested. See aiConnectionFingerprint and aiCurrentTest. */
  fingerprint: string;
  at: string;
  ok: boolean;
  reason?: AiErrorKind;
  model?: string;
  responseMs?: number;
}

/** What the owner chose in Settings. The API key is not part of this; see AiKeySource. */
export interface AiSettings {
  enabled: boolean;
  provider: AiProviderKind;
  /** Ignored for Anthropic and Mistral, required for an OpenAI-compatible service, optional for the local model and LM Studio. */
  address?: string | undefined;
  /** The owner's pick from the live list. There is no default. */
  model?: string | undefined;
  /** Absent means automatic. */
  thinking?: AiThinking | undefined;
  /** Absent means the default: longer for the owner's own hardware, shorter for a hosted service. */
  timeoutSeconds?: number | undefined;
  /** Absent means the middle step. */
  creativity?: AiCreativity | undefined;
  /** Tell the model to promise nothing beyond the guest's facts and the owner's own note. It does not change the check in code. On unless set to false. */
  onlyPromiseFromFacts?: boolean | undefined;
  /** Whether the screen lists the facts a draft used. The library returns them either way. */
  showFactsUsed?: boolean | undefined;
  /** Write the short daily note on Home with AI. Off unless set to true. */
  dailyNoteWithAi?: boolean | undefined;
  lastTest?: AiSavedTest | undefined;
  /** Requests allowed per calendar month. Absent means no limit. */
  monthlyRequestLimit?: number | undefined;
  /** The owner's own "how we sound" note. Absent means the built-in one. */
  guidanceOverride?: string | undefined;
}

export type AiAddressSettings = Pick<AiSettings, "provider" | "address">;
/** Everything that shapes a request to the provider. */
export type AiConnectionSettings = Pick<AiSettings, "provider" | "address" | "model" | "thinking" | "timeoutSeconds" | "creativity">;

/** Phase 2 implements this over the settings store. Nothing saved yet reads as undefined. */
export interface AiSettingsSource {
  read(): Promise<AiSettings | undefined>;
}

/**
 * Phase 2 implements this over the encrypted secret store. A key is stored together with
 * the scope it was entered for (see aiKeyScope) and is only handed back for that scope.
 */
export interface AiKeySource {
  read(scope: string): Promise<string | undefined>;
}

/** One request on the wire, already tied to the addresses that passed the destination check. */
export interface AiWireRequest {
  url: URL;
  /** The only addresses the connection may be opened to. The name is not looked up again. */
  addresses: readonly string[];
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  /** Certificate authorities to trust instead of the system's. Only tests set this. */
  ca?: readonly string[];
}

export interface AiWireResponse {
  status: number;
  /** Empty unless the status is 2xx: a failed answer's body is never read. */
  text: string;
}

export type AiSend = (request: AiWireRequest) => Promise<AiWireResponse>;

/** Seams for tests. Production code leaves all of them unset. */
export interface AiTransport {
  send?: AiSend | undefined;
  resolver?: OutboundAddressResolver | undefined;
  ca?: readonly string[] | undefined;
}

export type AiTokenCount = number | "not_reported";

export interface AiOutputFormat {
  name: string;
  schema: TSchema;
}

export interface AiGenerateRequest {
  system: string;
  prompt: string;
  /** Ask for JSON in this shape. The answer still has to be checked by the caller. */
  format?: AiOutputFormat;
  maxOutputTokens?: number;
  /** Absent means the provider's own timeout, which comes from Settings. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type AiFinish = "done" | "cut_off" | "refused" | "schema_failed";

/**
 * What is kept of a provider's answer. The model name a provider sends back is deliberately
 * not here: it is free text from outside, and what gets recorded is the model that was asked for.
 */
export interface AiAnswer {
  text: string;
  finish: AiFinish;
  inputTokens: AiTokenCount;
  outputTokens: AiTokenCount;
}

export interface AiModelOption {
  id: string;
  name: string;
}

/** Always asked of the provider just now. It is never empty: an empty answer is a failure with its own reason. */
export interface AiModelList {
  models: AiModelOption[];
}

export interface AiCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** One provider, one model. It has no tools and keeps nothing between calls. */
export interface AiProvider {
  readonly kind: AiProviderKind;
  readonly model: string | undefined;
  /** Host name the requests go to, for telling the owner where data goes. */
  readonly host: string;
  /** How long a request may take unless the request says otherwise. */
  readonly timeoutMs: number;
  generate(request: AiGenerateRequest): Promise<AiAnswer>;
  listModels(options?: AiCallOptions): Promise<AiModelList>;
}
