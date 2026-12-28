import { AiError, type AiErrorKind } from "./ai/errors.js";
import { GoogleConnectorError } from "./google/interfaces.js";
import { SettingsError } from "./settings-section.js";

/** AI failures that are not about what the owner entered. Every other kind answers 422. */
const AI_STATUS: Partial<Record<AiErrorKind, number>> = {
  redirected: 502,
  unreachable: 502,
  not_trusted: 502,
  wrong_key: 502,
  not_allowed: 502,
  not_found: 502,
  no_models: 502,
  rejected: 502,
  service_error: 502,
  malformed: 502,
  cut_off: 502,
  refused: 502,
  busy: 503,
  usage_unavailable: 503,
  timeout: 504,
  rate_limited: 429,
  monthly_limit: 429
};

/**
 * The refusal an owner may read, for the connector errors whose every message
 * is a fixed sentence written for the owner. Matched by class, never by shape:
 * other errors carry `code` too, and their text is not for the screen.
 */
export function ownerRefusal(error: unknown): SettingsError | undefined {
  if (error instanceof SettingsError) return error;
  if (error instanceof GoogleConnectorError) return new SettingsError(error.message, `google_${error.code}`, error.status);
  if (error instanceof AiError) return new SettingsError(error.message, `ai_${error.kind}`, AI_STATUS[error.kind] ?? 422);
  return undefined;
}
