import { createHash, randomBytes } from "node:crypto";
import type { GoogleEndpoints } from "./endpoints.js";

/** Identity scopes: who signed in, and nothing about their mail. */
export const GOOGLE_IDENTITY_SCOPES: readonly string[] = ["openid", "email"];
/** Send only. Reading, listing and deleting mail are not possible with this scope. */
export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";

export interface GooglePkce {
  verifier: string;
  challenge: string;
}

export function createGooglePkce(): GooglePkce {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier, "ascii").digest("base64url") };
}

export function googleAuthorizationUrl(input: {
  endpoints: GoogleEndpoints;
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  state: string;
  challenge: string;
  /** The address Google should offer first. */
  loginHint?: string;
}): string {
  const url = new URL(input.endpoints.authorization);
  url.search = new URLSearchParams({
    ...(input.loginHint ? { login_hint: input.loginHint } : {}),
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: input.scopes.join(" "),
    // Offline access asks for a refresh token; consent makes Google issue one every time.
    access_type: "offline",
    prompt: "consent",
    state: input.state,
    code_challenge: input.challenge,
    code_challenge_method: "S256"
  }).toString();
  return url.toString();
}

export interface GoogleTokenGrant {
  accessToken: string;
  expiresInSeconds: number;
  refreshToken?: string;
  scopes: string[];
}

export type GoogleTokenFailure =
  /** Google refused the code or refresh token: it expired or was revoked. */
  | "invalid_grant"
  /** Google refused the client ID or secret. */
  | "invalid_client"
  /** Any other refusal. */
  | "refused"
  /** Google could not be reached or answered with a server error. Nothing is known to be wrong. */
  | "unavailable"
  | "invalid_response";

export type GoogleTokenResult =
  | { ok: true; grant: GoogleTokenGrant }
  | { ok: false; failure: GoogleTokenFailure };

export interface GoogleHttp {
  endpoints: GoogleEndpoints;
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
}

async function postForm(
  http: GoogleHttp,
  url: string,
  fields: Record<string, string>
): Promise<{ status: number; body: Record<string, unknown> } | undefined> {
  try {
    const response = await http.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(fields).toString(),
      // Secrets are in the body, so they must not follow a redirect to another host.
      redirect: "error",
      signal: AbortSignal.timeout(http.timeoutMs)
    });
    const parsed: unknown = await response.json().catch(() => undefined);
    return {
      status: response.status,
      body: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
    };
  } catch {
    return undefined;
  }
}

async function requestToken(http: GoogleHttp, fields: Record<string, string>): Promise<GoogleTokenResult> {
  const response = await postForm(http, http.endpoints.token, fields);
  if (!response || response.status >= 500) return { ok: false, failure: "unavailable" };
  if (response.status !== 200) {
    const error = response.body["error"];
    return { ok: false, failure: error === "invalid_grant" || error === "invalid_client" ? error : "refused" };
  }
  const { access_token: accessToken, expires_in: expiresIn, refresh_token: refreshToken, scope } = response.body;
  if (typeof accessToken !== "string" || !accessToken || typeof expiresIn !== "number" || !(expiresIn > 0)) {
    return { ok: false, failure: "invalid_response" };
  }
  return {
    ok: true,
    grant: {
      accessToken,
      expiresInSeconds: expiresIn,
      ...(typeof refreshToken === "string" && refreshToken ? { refreshToken } : {}),
      scopes: typeof scope === "string" ? scope.split(" ").filter(Boolean) : []
    }
  };
}

export function exchangeGoogleCode(http: GoogleHttp, input: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
  verifier: string;
}): Promise<GoogleTokenResult> {
  return requestToken(http, {
    grant_type: "authorization_code",
    client_id: input.clientId,
    client_secret: input.clientSecret,
    redirect_uri: input.redirectUri,
    code: input.code,
    code_verifier: input.verifier
  });
}

export function refreshGoogleToken(http: GoogleHttp, input: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}): Promise<GoogleTokenResult> {
  return requestToken(http, {
    grant_type: "refresh_token",
    client_id: input.clientId,
    client_secret: input.clientSecret,
    refresh_token: input.refreshToken
  });
}

/** True when Google confirmed the token no longer works, including when it had ended before. */
export async function revokeGoogleToken(http: GoogleHttp, token: string): Promise<boolean> {
  const response = await postForm(http, http.endpoints.revocation, { token });
  return response?.status === 200 || (response?.status === 400 && response.body["error"] === "invalid_token");
}

/** The address of the account that signed in, from Google's userinfo endpoint. */
export async function fetchGoogleAccountEmail(http: GoogleHttp, accessToken: string): Promise<string | undefined> {
  try {
    const response = await http.fetch(http.endpoints.userinfo, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(http.timeoutMs)
    });
    if (response.status !== 200) return undefined;
    const body = await response.json() as { email?: unknown };
    return typeof body.email === "string" && /^[^\s@]+@[^\s@]+$/.test(body.email) ? body.email : undefined;
  } catch {
    return undefined;
  }
}
