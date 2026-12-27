import type { TSchema } from "@sinclair/typebox";
import type { OutboundAddressResolver } from "../outbound-url.js";

export const AI_PROVIDER_KINDS = ["anthropic", "openai-compatible", "local"] as const;
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number];

/** What the owner chose in Settings. The API key is not part of this; see AiKeySource. */
export interface AiSettings {
  enabled: boolean;
  provider: AiProviderKind;
  /** Ignored for Anthropic, required for an OpenAI-compatible service, optional for the local model. */
  address?: string;
  model?: string;
  /** Requests allowed per calendar month. Absent means no limit. */
  monthlyRequestLimit?: number;
  /** The owner's own "how we sound" note. Absent means the built-in one. */
  guidanceOverride?: string;
}

export type AiAddressSettings = Pick<AiSettings, "provider" | "address">;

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
}

export interface AiWireResponse {
  status: number;
  /** Empty unless the status is 2xx: a failed answer's body is never read. */
  text: string;
}

export type AiSend = (request: AiWireRequest) => Promise<AiWireResponse>;

/** Seams for tests. Production code leaves both unset. */
export interface AiTransport {
  send?: AiSend | undefined;
  resolver?: OutboundAddressResolver | undefined;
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
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type AiFinish = "done" | "cut_off" | "refused" | "schema_failed";

export interface AiAnswer {
  text: string;
  finish: AiFinish;
  /** The model the provider says it used. */
  model: string;
  inputTokens: AiTokenCount;
  outputTokens: AiTokenCount;
}

export interface AiModelOption {
  id: string;
  name: string;
}

export interface AiModelList {
  /** "built_in" when the provider could not be asked yet, for example before a key is saved. */
  source: "live" | "built_in";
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
  generate(request: AiGenerateRequest): Promise<AiAnswer>;
  listModels(options?: AiCallOptions): Promise<AiModelList>;
}
