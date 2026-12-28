import type { IncomingHttpHeaders } from "node:http";

/** The sample key in compose.yaml, whose services listen inside a container. */
export const COMPOSE_SAMPLE_KEY = "lip-local-compose-key-change-me";

/** Keys and placeholders printed in the documentation, so anyone may know them. */
const PUBLISHED_KEYS = new Set([
  "lip-dev-key",
  COMPOSE_SAMPLE_KEY,
  "lip-cloud-dev-key",
  "local-dev-key",
  "replace-with-a-secret",
  "replace-with-a-long-local-key",
  "replace-with-at-least-16-characters",
  "PASTE-YOUR-KEY-HERE",
  "YOUR_KEY"
]);

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

const FORWARDING_HEADER = /^(forwarded|x-forwarded-.+|x-real-ip)$/;

export function isPublishedKey(apiKey: string): boolean {
  return PUBLISHED_KEYS.has(apiKey);
}

export function publishedKeyMessage(variable: string): string {
  return `${variable} is a default or sample key from the documentation, and other people could reach this ` +
    `server. Set ${variable} to a long random value, for example from: openssl rand -hex 32`;
}

/**
 * False when a published key is active and the request names another address or
 * came through a proxy. This protects browsers. A client that connects directly
 * can send any header, so where the server listens is checked when it starts.
 */
export function publishedKeyMayAnswer(apiKey: string, headers: IncomingHttpHeaders): boolean {
  return !isPublishedKey(apiKey) || (
    LOCAL_HOST.test(headers.host ?? "") &&
    !Object.keys(headers).some((name) => FORWARDING_HEADER.test(name))
  );
}

/** Call before a server starts, with the address other people will use for it. */
export function assertPublishedKeyIsLocal(
  apiKey: string,
  publicUrl: string | undefined,
  variable: string
): void {
  if (!publicUrl || !isPublishedKey(apiKey)) return;
  if (URL.canParse(publicUrl) && LOCAL_HOST.test(new URL(publicUrl).host)) return;
  throw new Error(publishedKeyMessage(variable));
}
