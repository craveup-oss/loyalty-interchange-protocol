import { NOT_ACCEPTED, REFUSED, SLOW_DOWN, UNREACHABLE } from "./gmail-errors.js";
import type { GmailSendOutcome } from "./send-log.js";

const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"]);
/** Failures that happen before any byte of the request leaves, so Google cannot have the message. */
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);
/** These can also end a request that was already on its way. */
const NO_ROUTE = new Set(["ENETUNREACH", "EHOSTUNREACH"]);

export interface GmailRequestResult {
  outcome: GmailSendOutcome;
  failure?: string;
  /** Google did not accept the access token, and so did not take the message. */
  unauthorized?: boolean;
}

interface GmailAnswer {
  id?: unknown;
  threadId?: unknown;
  error?: { errors?: Array<{ reason?: unknown }> };
}

function neverConnected(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const { code, syscall, cause, errors } = error as { code?: unknown; syscall?: unknown; cause?: unknown; errors?: unknown };
  if (typeof code === "string" && (NEVER_CONNECTED.has(code) || (NO_ROUTE.has(code) && syscall === "connect"))) return true;
  if (Array.isArray(errors) && errors.length > 0) return errors.every((inner) => neverConnected(inner, depth + 1));
  return neverConnected(cause, depth + 1);
}

/** Hands one message to Gmail and reads what the answer proves. Never throws. */
export async function requestGmailSend(input: {
  fetch: typeof globalThis.fetch;
  url: string;
  token: string;
  raw: string;
  timeoutMs: number;
}): Promise<GmailRequestResult> {
  let response: Response;
  try {
    response = await input.fetch(input.url, {
      method: "POST",
      headers: { authorization: `Bearer ${input.token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ raw: input.raw }),
      redirect: "error",
      signal: AbortSignal.timeout(input.timeoutMs)
    });
  } catch (error) {
    return neverConnected(error)
      ? { outcome: { kind: "not_accepted" }, failure: UNREACHABLE }
      : { outcome: { kind: "unknown" } };
  }
  const body = await response.json().catch(() => undefined) as GmailAnswer | undefined;
  return response.ok ? { outcome: accepted(body) } : refused(response.status, body);
}

function accepted(body: GmailAnswer | undefined): GmailSendOutcome {
  // Without Gmail's id there is no proof the message was taken.
  if (typeof body?.id !== "string" || !body.id) return { kind: "unknown" };
  return {
    kind: "sent",
    gmail_message_id: body.id,
    ...(typeof body.threadId === "string" ? { gmail_thread_id: body.threadId } : {})
  };
}

function refused(status: number, body: GmailAnswer | undefined): GmailRequestResult {
  // A server error does not say whether the message was taken before things went wrong.
  if (status >= 500) return { outcome: { kind: "unknown" } };
  if (status === 401) return { outcome: { kind: "not_accepted" }, failure: REFUSED, unauthorized: true };
  const reason = body?.error?.errors?.[0]?.reason;
  const slowDown = status === 429 || (typeof reason === "string" && RATE_REASONS.has(reason));
  return {
    outcome: { kind: "not_accepted" },
    failure: slowDown ? SLOW_DOWN : status === 403 ? REFUSED : NOT_ACCEPTED
  };
}
