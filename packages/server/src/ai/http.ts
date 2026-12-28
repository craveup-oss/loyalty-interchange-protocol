import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { resolveAiDestination } from "./address.js";
import { AiError, aiErrorForStatus, type AiErrorKind } from "./errors.js";
import type { AiProviderKind, AiTransport, AiWireRequest, AiWireResponse } from "./types.js";

export const AI_DEFAULT_TIMEOUT_MS = 60_000;
/** For asking which models exist: no model has to load for that. */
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
  allowPrivateNetworks?: boolean | undefined;
}

/** Answers every lookup from the checked addresses, so the name is never resolved again. */
export function pinnedLookup(addresses: readonly string[]): LookupFunction {
  const entries = addresses.map((address) => ({ address, family: isIP(address) })).filter(({ family }) => family > 0);
  return (_hostname, options, callback) => {
    const usable = entries.filter(({ family }) => !options.family || family === options.family);
    const first = usable[0];
    if (first === undefined) {
      callback(new Error("no checked address to connect to"), "", 0);
    } else if (options.all) {
      callback(null, usable);
    } else {
      callback(null, first.address, first.family);
    }
  };
}

function certificateProblem(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code.startsWith("ERR_TLS_") || code.includes("CERT") || code.includes("SIGNATURE"));
}

/**
 * Sends one request over a fresh connection to an address that was already checked. The
 * original host name is kept for the Host header and for TLS: the certificate must be
 * valid for that name, never for the address dialled, and that check cannot be switched
 * off from outside. Redirects are never followed, and the body of a failed answer is never read.
 */
export function sendAiRequest({ url, addresses, method, headers, body, signal, ca }: AiWireRequest): Promise<AiWireResponse> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literal = isIP(host) > 0;
  return new Promise<AiWireResponse>((resolve, reject) => {
    if (literal ? !addresses.includes(host) : addresses.length === 0) {
      reject(new Error("no checked address to connect to"));
      return;
    }
    const secure = url.protocol === "https:";
    const request = (secure ? httpsRequest : httpRequest)(
      {
        host,
        port: url.port === "" ? (secure ? 443 : 80) : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method,
        headers: body === undefined ? headers : { ...headers, "content-length": String(Buffer.byteLength(body)) },
        lookup: pinnedLookup(addresses),
        agent: false,
        signal,
        ...(secure ? { rejectUnauthorized: true, ...(literal ? {} : { servername: host }), ...(ca ? { ca: [...ca] } : {}) } : {})
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          response.destroy();
          resolve({ status, text: "" });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > LARGEST_ANSWER_BYTES) {
            response.destroy();
            reject(new AiError("malformed"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => resolve({ status, text: Buffer.concat(chunks).toString("utf8") }));
        response.on("error", () => reject(new AiError("malformed")));
        response.on("close", () => {
          if (!response.complete) reject(new AiError("malformed"));
        });
      }
    );
    request.on("error", (error) => reject(certificateProblem(error) ? new AiError("not_trusted") : error));
    request.end(body);
  });
}

/** The work's own result, or the signal's reason as soon as it stops. */
export function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * The only way this library talks to a provider. It checks the destination, connects only
 * to the addresses that passed, never follows a redirect (a key must not reach another
 * host, and neither must guest facts), enforces the timeout through the whole answer, and
 * returns parsed JSON or a fixed AiError.
 */
export async function aiHttpJson(call: AiHttpCall): Promise<unknown> {
  const timeout = AbortSignal.timeout(call.timeoutMs ?? AI_DEFAULT_TIMEOUT_MS);
  const signal = call.signal ? AbortSignal.any([timeout, call.signal]) : timeout;
  const stopped = (): AiError => new AiError(call.signal?.aborted ? "cancelled" : "timeout");
  const failure = (error: unknown, otherwise: AiErrorKind): AiError =>
    signal.aborted ? stopped() : error instanceof AiError ? error : new AiError(otherwise);
  if (signal.aborted) throw stopped();

  let addresses: string[];
  try {
    const policy = { allowPrivateNetworks: call.allowPrivateNetworks, resolver: call.transport?.resolver };
    addresses = await untilStopped(resolveAiDestination(call.provider, call.url, policy), signal);
  } catch (error) {
    throw failure(error, "address_not_allowed");
  }

  let response: AiWireResponse;
  try {
    response = await (call.transport?.send ?? sendAiRequest)({
      url: call.url,
      addresses,
      method: call.method,
      headers: { accept: "application/json", ...(call.body === undefined ? {} : { "content-type": "application/json" }), ...call.headers },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      signal,
      ...(call.transport?.ca ? { ca: call.transport.ca } : {})
    });
  } catch (error) {
    throw failure(error, "unreachable");
  }
  if (response.status < 200 || response.status >= 300) throw aiErrorForStatus(response.status);
  try {
    return JSON.parse(response.text) as unknown;
  } catch {
    throw new AiError("malformed");
  }
}
