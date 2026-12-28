import { request as httpsRequest } from "node:https";
import { pinnedLookup } from "./ai/http.js";
import { assertSafeOutboundDestination, resolveHostAddresses, type SafeOutboundUrlOptions } from "./outbound-url.js";

export interface OutboundPost {
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export type OutboundSender = (post: OutboundPost) => Promise<{ ok: boolean; status: number }>;

function postPinned(url: URL, addresses: readonly string[], { headers, body, signal }: OutboundPost): ReturnType<OutboundSender> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      {
        host: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
        servername: url.hostname,
        lookup: pinnedLookup(addresses),
        agent: false,
        signal
      },
      (response) => {
        const status = response.statusCode ?? 0;
        response.destroy();
        resolve({ ok: status >= 200 && status < 300, status });
      }
    );
    request.on("error", (error) => reject(signal.aborted ? signal.reason : error));
    // Any other ending, such as a switch of protocol, reports neither a response nor an error.
    request.on("close", () => reject(signal.aborted ? signal.reason : new Error("The receiver closed the connection without a response")));
    request.end(body);
  });
}

/**
 * Checks a destination and returns the way to post to it. A name that was looked
 * up is reached only at the addresses that passed. Redirects are never followed.
 */
export async function checkedSender(
  destination: string,
  options: SafeOutboundUrlOptions & { fetch?: typeof globalThis.fetch | undefined } = {}
): Promise<OutboundSender> {
  const { fetch, resolver = fetch ? false : resolveHostAddresses, ...policy } = options;
  let addresses: readonly string[] = [];
  const url = await assertSafeOutboundDestination(destination, {
    ...policy,
    resolver: resolver && (async (hostname) => (addresses = await resolver(hostname)))
  });
  if (!fetch && addresses.length > 0) return (post) => postPinned(url, addresses, post);
  return (post) => (fetch ?? globalThis.fetch)(destination, { method: "POST", ...post, redirect: "error" });
}
