import { assertAiDestination } from "./address.js";
import { AiError, aiErrorForStatus, type AiErrorKind } from "./errors.js";
import type { AiProviderKind, AiTransport } from "./types.js";

export const AI_DEFAULT_TIMEOUT_MS = 60_000;
export const AI_SHORT_TIMEOUT_MS = 10_000;
/** Far larger than any real answer; stops a broken or hostile server filling memory. */
const LARGEST_ANSWER_BYTES = 2_000_000;

export interface AiHttpCall {
  provider: AiProviderKind;
  url: URL;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  transport?: AiTransport | undefined;
}

async function readAnswer(response: Response): Promise<string> {
  if (!response.body) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > LARGEST_ANSWER_BYTES) throw new AiError("malformed");
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new AiError("timeout"));
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * The only way this library talks to a provider. It checks the destination, never follows
 * a redirect (a key must not reach another host, and neither must guest facts), enforces
 * the timeout through the whole answer, and returns parsed JSON or a fixed AiError.
 */
export async function aiHttpJson(call: AiHttpCall): Promise<unknown> {
  const timeout = AbortSignal.timeout(call.timeoutMs ?? AI_DEFAULT_TIMEOUT_MS);
  const signal = call.signal ? AbortSignal.any([timeout, call.signal]) : timeout;
  const stopped = (otherwise: AiErrorKind): AiError =>
    new AiError(call.signal?.aborted ? "cancelled" : timeout.aborted ? "timeout" : otherwise);
  if (call.signal?.aborted) throw new AiError("cancelled");

  try {
    await untilStopped(assertAiDestination(call.provider, call.url, call.transport?.resolver), signal);
  } catch (error) {
    throw signal.aborted ? stopped("timeout") : error;
  }

  let response: Response;
  try {
    response = await (call.transport?.fetch ?? fetch)(call.url, {
      method: call.method,
      headers: { accept: "application/json", ...(call.body === undefined ? {} : { "content-type": "application/json" }), ...call.headers },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      redirect: "manual",
      signal
    });
  } catch {
    throw stopped("unreachable");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw aiErrorForStatus(response.status);
  }

  let text: string;
  try {
    text = await readAnswer(response);
  } catch {
    throw stopped("malformed");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AiError("malformed");
  }
}
