import { GoogleConnectorError } from "./interfaces.js";
import {
  exchangeGoogleCode,
  fetchGoogleAccountEmail,
  revokeGoogleToken,
  type GoogleHttp,
  type GoogleTokenFailure
} from "./oauth.js";
import { googlePermissionsIn } from "./permissions.js";

export const EXPIRED = "That sign-in was not finished in time or was already used. Start again from Settings.";
const UNAVAILABLE = "Google could not be reached. Nothing was changed. Try again in a few minutes.";
const CLIENT_REJECTED = "Google did not accept the client ID and client secret. Check both in Settings.";
const NOT_REVOKED =
  "Google did not confirm that the access has ended. To end it yourself, open your Google Account and remove this app from the apps with access.";

/** What Google gave for one account. */
export interface GoogleSignIn {
  email: string;
  scopes: string[];
  refreshToken: string;
  accessToken: string;
  expiresInSeconds: number;
}

/** Ends access at Google. Returns what to tell the owner if Google did not confirm it. */
export async function endGoogleAccess(http: GoogleHttp, tokens: readonly string[]): Promise<string | undefined> {
  const ended: boolean[] = [];
  for (const token of tokens) ended.push(await revokeGoogleToken(http, token));
  return ended.every(Boolean) ? undefined : NOT_REVOKED;
}

/** Hands back access that will not be kept. The returned error also says so if that did not work. */
export async function handBack(
  http: GoogleHttp,
  tokens: readonly string[],
  error: GoogleConnectorError
): Promise<GoogleConnectorError> {
  const notice = await endGoogleAccess(http, tokens);
  return notice ? new GoogleConnectorError(error.code, `${error.message} ${notice}`, error.status) : error;
}

export function tokenFailure(
  failure: GoogleTokenFailure,
  grantCode: "authorization_expired" | "reconnect_needed",
  grantMessage: string
): GoogleConnectorError {
  if (failure === "invalid_grant") return new GoogleConnectorError(grantCode, grantMessage, 409);
  if (failure === "invalid_client") return new GoogleConnectorError("client_rejected", CLIENT_REJECTED, 409);
  if (failure === "unavailable") return new GoogleConnectorError("google_unavailable", UNAVAILABLE, 503);
  return new GoogleConnectorError(
    "invalid_response",
    "Google answered in a way OpenRegulars did not expect. Nothing was changed. Try again, and check the client in Google Cloud if it keeps happening.",
    502
  );
}

/** Turns the code from Google's screen into lasting access for a known account, or hands back what it got. */
export async function redeemGoogleCode(
  http: GoogleHttp,
  input: Parameters<typeof exchangeGoogleCode>[1]
): Promise<GoogleSignIn> {
  const exchanged = await exchangeGoogleCode(http, input);
  if (!exchanged.ok) throw tokenFailure(exchanged.failure, "authorization_expired", EXPIRED);
  const { accessToken, refreshToken, scopes, expiresInSeconds } = exchanged.grant;
  if (!refreshToken) {
    throw new GoogleConnectorError(
      "permission_missing",
      "Google did not give lasting access, so mail could not be sent later. Choose Connect again and allow access when asked.",
      409
    );
  }
  if (!Object.values(googlePermissionsIn(scopes)).some(Boolean)) {
    throw await handBack(http, [refreshToken], new GoogleConnectorError(
      "permission_missing",
      "Nothing was allowed on Google's screen, so the account was not connected. Choose Connect again and tick the box for sending email.",
      409
    ));
  }
  const email = await fetchGoogleAccountEmail(http, accessToken);
  if (!email) throw await handBack(http, [refreshToken], new GoogleConnectorError("google_unavailable", UNAVAILABLE, 503));
  return { email, scopes, refreshToken, accessToken, expiresInSeconds };
}
