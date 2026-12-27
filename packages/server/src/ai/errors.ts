/**
 * Every way AI drafting can fail, each with one fixed sentence the owner can act on.
 * Nothing a provider sends back is ever copied into an error, so it cannot reach the
 * screen or a log.
 */
export const AI_ERROR_MESSAGES = {
  off: "AI drafting is switched off. Turn it on in Settings to use it.",
  no_model: "No model is chosen yet. Pick one in Settings.",
  no_key: "This AI service needs an API key. Add one in Settings.",
  no_address: "This AI service needs an address. Add one in Settings.",
  address_not_allowed:
    "That address cannot be used. Use an https:// address. Plain http:// works only for a computer on your own network, and only where this server allows it.",
  local_off:
    "Models on your own computer or network are switched off on this server. Choose a hosted AI service instead, or ask whoever runs this server to switch them on.",
  redirected: "The AI service address sent us somewhere else, so nothing more was sent. Check the address in Settings.",
  unreachable: "Could not reach the AI service. Check the address and that the service is running.",
  not_trusted: "The AI service's security certificate could not be checked, so nothing was sent. Check the address in Settings.",
  wrong_key: "The AI service did not accept the API key. Check the key in Settings.",
  not_allowed: "The AI service account is not allowed to do this. Check billing and permissions with the service.",
  not_found: "The AI service did not recognise the model or the address. Check both in Settings.",
  no_models: "The AI service answered but has no models to offer. Load or download a model there, then try again.",
  rate_limited: "The AI service says you have reached a limit. Wait a minute and try again.",
  busy: "The AI service is overloaded right now. Try again in a few minutes.",
  timeout: "The AI service took too long to answer. Try again, or raise the timeout in Settings.",
  cancelled: "The request was stopped before it finished.",
  rejected: "The AI service did not accept the request. Set Thinking to Automatic and Creativity to the middle step, or try a different model.",
  service_error: "Something went wrong with the AI service. Try again in a few minutes.",
  malformed: "The AI service sent back an answer that could not be used. Try again, or pick a different model.",
  cut_off: "The answer was cut off before it finished. Try again, or pick a different model.",
  refused: "The AI service declined to write this. Change your note and try again, or write the message yourself.",
  draft_too_long: "The draft came back too long, so it was thrown away. Try again, or use the standard message.",
  draft_blank: "The draft left a blank such as [Name] unfilled, so it was thrown away. Try again, or use the standard message.",
  draft_link: "The draft had a link, a web address or an email address that is not in your note, so it was thrown away. Try again, or add the address to your note.",
  draft_number:
    "The draft had a number, a time, a price or a percentage that is not in this guest's details or your note, so it was thrown away. Try again, or put the number in your note.",
  draft_other_reward: "The draft named a reward this guest does not have, so it was thrown away. Try again, or use the standard message.",
  usage_unavailable: "This request could not be counted, so nothing was sent. Try again in a moment.",
  monthly_limit: "You have reached this month's limit for AI requests. Raise the limit in Settings, or wait until next month.",
  timeout_out_of_range: "Set the timeout to a whole number of seconds from 5 to 600, or leave it empty.",
  guidance_too_long: "Keep the \"how we sound\" note under 2,000 characters.",
  note_too_long: "Keep your note for this message under 500 characters.",
  no_restaurant_name: "Add your restaurant's name before drafting a message."
} as const;

export type AiErrorKind = keyof typeof AI_ERROR_MESSAGES;

export class AiError extends Error {
  public readonly kind: AiErrorKind;

  public constructor(kind: AiErrorKind) {
    super(AI_ERROR_MESSAGES[kind]);
    this.name = "AiError";
    this.kind = kind;
  }
}

export interface AiFailure {
  ok: false;
  reason: AiErrorKind;
  message: string;
}

export type AiResult<T> = { ok: true; value: T } | AiFailure;

/** Anything unexpected becomes the generic failure; its own text is dropped. */
export function aiFailure(error: unknown): AiFailure {
  const reason: AiErrorKind = error instanceof AiError ? error.kind : "service_error";
  return { ok: false, reason, message: AI_ERROR_MESSAGES[reason] };
}

/** The failure for an HTTP status. The response body is never consulted. */
export function aiErrorForStatus(status: number): AiError {
  if (status >= 300 && status < 400) return new AiError("redirected");
  if (status === 401) return new AiError("wrong_key");
  if (status === 402 || status === 403) return new AiError("not_allowed");
  if (status === 404) return new AiError("not_found");
  if (status === 408 || status === 504) return new AiError("timeout");
  if (status === 429) return new AiError("rate_limited");
  if (status === 503 || status === 529) return new AiError("busy");
  if (status >= 400 && status < 500) return new AiError("rejected");
  return new AiError("service_error");
}
