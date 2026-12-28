/** Keys printed in the documentation, so anyone may know them. */
const PUBLISHED_KEYS = new Set([
  "lip-dev-key",
  "lip-local-compose-key-change-me",
  "lip-cloud-dev-key"
]);

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

/** False when a published key is asked for under any address but this computer's own. */
export function publishedKeyMayAnswer(apiKey: string, hostHeader: string | undefined): boolean {
  return !PUBLISHED_KEYS.has(apiKey) || LOCAL_HOST.test(hostHeader ?? "");
}

/** Call before a server starts, with the address other people will use for it. */
export function assertPublishedKeyIsLocal(
  apiKey: string,
  publicUrl: string | undefined,
  variable: string
): void {
  if (!publicUrl) return;
  const host = URL.canParse(publicUrl) ? new URL(publicUrl).host : undefined;
  if (publishedKeyMayAnswer(apiKey, host)) return;
  throw new Error(
    `${variable} is a development key from the documentation, and ${host ?? "the public address"} is not ` +
    `an address on this computer. Set ${variable} to a long random value, for example from: openssl rand -hex 32`
  );
}
