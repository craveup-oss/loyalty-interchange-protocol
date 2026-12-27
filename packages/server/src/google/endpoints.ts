import { isIP } from "node:net";

export interface GoogleEndpoints {
  authorization: string;
  token: string;
  revocation: string;
  userinfo: string;
  gmailSend: string;
  /** True when a local fake stands in for Google, so no real mail is sent. */
  test: boolean;
}

export const GOOGLE_ENDPOINTS: GoogleEndpoints = Object.freeze({
  authorization: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  revocation: "https://oauth2.googleapis.com/revoke",
  userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
  gmailSend: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
  test: false
});

/** The second setting that has to be present, word for word, before a fake is used. */
export const GOOGLE_TEST_ACKNOWLEDGEMENT = "fake-google-sends-no-real-email";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase().replace(/^\[|\]$/g, ""));
}

function refuse(reason: string): never {
  throw new Error(
    `LIP_GOOGLE_TEST_BASE_URL is set but cannot be used: ${reason}. It is only for automated tests against a ` +
    "fake Google on this machine. Remove it to use Google."
  );
}

/**
 * Chooses Google's hosts. A fake is used only for a loopback address together
 * with the exact acknowledgement, and a half-set pair fails loudly: the client
 * secret and refresh token are sent to whatever host this returns.
 */
export function resolveGoogleEndpoints(
  input: { testBaseUrl?: string | undefined; acknowledgement?: string | undefined } = {}
): GoogleEndpoints {
  const base = input.testBaseUrl?.trim();
  if (!base) return GOOGLE_ENDPOINTS;
  if (input.acknowledgement !== GOOGLE_TEST_ACKNOWLEDGEMENT) {
    refuse(`LIP_GOOGLE_TEST_ACKNOWLEDGEMENT must be "${GOOGLE_TEST_ACKNOWLEDGEMENT}"`);
  }
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    refuse("it is not an address");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "http:" || !isLoopbackHost(hostname) || (isIP(hostname) === 0 && hostname !== "localhost")) {
    refuse("it must be an http address on this machine, such as http://127.0.0.1:4010");
  }
  if (!url.port) refuse("it must name a port");
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    refuse("it must be only a host and port");
  }
  const origin = url.origin;
  return {
    authorization: `${origin}/o/oauth2/v2/auth`,
    token: `${origin}/token`,
    revocation: `${origin}/revoke`,
    userinfo: `${origin}/v1/userinfo`,
    gmailSend: `${origin}/gmail/v1/users/me/messages/send`,
    test: true
  };
}

export function googleEndpointsFromEnvironment(
  environment: Record<string, string | undefined>
): GoogleEndpoints {
  return resolveGoogleEndpoints({
    testBaseUrl: environment["LIP_GOOGLE_TEST_BASE_URL"],
    acknowledgement: environment["LIP_GOOGLE_TEST_ACKNOWLEDGEMENT"]
  });
}
