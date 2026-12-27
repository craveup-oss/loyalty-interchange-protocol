import { createHash } from "node:crypto";
import { aiAddressFingerprint, aiAddressOnOwnNetwork } from "./address.js";
import { AiError, type AiResult } from "./errors.js";
import { AI_PROVIDER_TRAITS } from "./traits.js";
import type { AiCreativity, AiProviderKind, AiSavedTest, AiSettings } from "./types.js";

/** A model on the owner's own hardware may have to load first, so it gets longer by default. */
export const AI_TIMEOUT_SECONDS = { shortest: 5, longest: 600, ownHardware: 180, hosted: 60 } as const;

/** How long one request may take, from the owner's setting or the default for where the model runs. */
export function aiTimeoutMs(settings: Pick<AiSettings, "provider" | "address" | "timeoutSeconds">): number {
  const { shortest, longest, ownHardware, hosted } = AI_TIMEOUT_SECONDS;
  const chosen = settings.timeoutSeconds;
  const seconds =
    chosen !== undefined && Number.isFinite(chosen) ? Math.min(longest, Math.max(shortest, Math.round(chosen))) : aiAddressOnOwnNetwork(settings) ? ownHardware : hosted;
  return seconds * 1000;
}

/** What to save from the timeout box. Empty saves nothing, which means the default. */
export function aiTimeoutSecondsToStore(typed: string | number | undefined): number | undefined {
  const text = typeof typed === "number" ? String(typed) : (typed?.trim() ?? "");
  if (text === "") return undefined;
  const seconds = /^\d{1,4}$/.test(text) ? Number(text) : Number.NaN;
  if (!(seconds >= AI_TIMEOUT_SECONDS.shortest && seconds <= AI_TIMEOUT_SECONDS.longest)) throw new AiError("timeout_out_of_range");
  return seconds;
}

/** The sampling temperature for a creativity step, where the provider takes one. The middle step leaves it alone. */
export function aiTemperature(provider: AiProviderKind, creativity: AiCreativity | undefined): number | undefined {
  const steps = AI_PROVIDER_TRAITS[provider].temperature;
  return steps === undefined || creativity === undefined || creativity === "balanced" ? undefined : steps[creativity];
}

type TestedSettings = Pick<AiSettings, "provider" | "address" | "model" | "thinking" | "creativity">;

/**
 * What a connection test was run against: everything that shapes the request, as a SHA-256
 * so that no address is kept in readable form. The API key is deliberately not part of it,
 * so saving a new key must clear the saved test itself.
 */
export function aiConnectionFingerprint(settings: TestedSettings): string {
  const shape = [aiAddressFingerprint(settings), settings.model?.trim() ?? "", settings.thinking ?? "automatic", settings.creativity ?? "balanced"];
  return createHash("sha256").update(JSON.stringify(shape)).digest("hex");
}

/** The record to keep after "Test connection". It has no room for anything the provider said. */
export function aiTestToSave(settings: TestedSettings, result: AiResult<{ model: string; responseMs: number }>, at: Date): AiSavedTest {
  const tested = { fingerprint: aiConnectionFingerprint(settings), at: at.toISOString() };
  return result.ok ? { ...tested, ok: true, model: result.value.model, responseMs: result.value.responseMs } : { ...tested, ok: false, reason: result.reason };
}

/** The saved test, unless provider, address, model, thinking or creativity changed since: then there is none to show. */
export function aiCurrentTest(settings: Pick<AiSettings, "provider"> & Partial<AiSettings>): AiSavedTest | undefined {
  const saved = settings.lastTest;
  return saved !== undefined && saved.fingerprint === aiConnectionFingerprint(settings) ? saved : undefined;
}
