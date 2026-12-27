import { createHash, randomUUID } from "node:crypto";
import { GOOGLE_ENDPOINTS, type GoogleEndpoints } from "./endpoints.js";
import {
  GoogleConnectorError,
  type GmailSettings,
  type GmailSettingsStore,
  type GoogleSecretStore
} from "./interfaces.js";
import {
  GMAIL_SEND_SCOPE,
  GOOGLE_IDENTITY_SCOPES,
  createGooglePkce,
  exchangeGoogleCode,
  fetchGoogleAccountEmail,
  googleAuthorizationUrl,
  refreshGoogleToken,
  revokeGoogleToken,
  type GoogleHttp,
  type GoogleTokenFailure
} from "./oauth.js";
import { checkGoogleRedirectUri } from "./redirect-uri.js";
import { googleSigningKey, readGoogleToken, signGoogleToken } from "./signing.js";

export interface GoogleConnectionOptions {
  secrets: GoogleSecretStore;
  settings: GmailSettingsStore;
  endpoints?: GoogleEndpoints;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  /** How long the owner has to finish on Google's screen. */
  stateLifetimeMs?: number;
  timeoutMs?: number;
}

export interface GoogleConnectionStatus {
  state: "not_set_up" | "ready_to_connect" | "connected" | "reconnect_needed";
  client_id?: string;
  client_secret: { configured: boolean; last_four?: string };
  email?: string;
  connected_at?: string;
  /** One entry per feature, so each permission is shown and granted on its own. */
  permissions: { send_mail: boolean };
  /** True when a fake Google is in use and no real mail leaves. */
  test_mode: boolean;
}

interface PendingAuthorization {
  verifier: string;
  redirectUri: string;
  clientId: string;
  binding: string;
  expiresAt: number;
}

const STATE_PURPOSE = "oauth-state";
const MAX_PENDING = 20;
const EXPIRED = "That sign-in was not finished in time or was already used. Start again from Settings.";
const UNAVAILABLE = "Google could not be reached. Nothing was changed. Try again in a few minutes.";
const CLIENT_REJECTED = "Google did not accept the client ID and client secret. Check both in Settings.";
const RECONNECT = "Google ended the connection to the mail account. Open Settings and choose Connect again.";
const ENDED = "The mail account was disconnected or changed just now. Check the connection in Settings.";

function hashed(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function clean(value: unknown, label: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > 300 || /\s/.test(text)) {
    throw new GoogleConnectorError("setup_incomplete", `Paste the ${label} exactly as Google shows it, without spaces.`, 422);
  }
  return text;
}

/**
 * Owns the sign-in with Google: starting it, finishing it, keeping an access
 * token fresh, and ending it. The refresh token and client secret go through
 * the secrets interface; access tokens exist only in this object.
 */
export class GoogleConnection {
  private readonly secrets: GoogleSecretStore;
  private readonly settings: GmailSettingsStore;
  private readonly http: GoogleHttp;
  private readonly now: () => number;
  private readonly stateLifetimeMs: number;
  private readonly pending = new Map<string, PendingAuthorization>();
  private access: { token: string; expiresAt: number } | undefined;
  private refreshing: Promise<string> | undefined;
  /**
   * Changes whenever the connection is replaced or ended. Work that began under
   * an earlier number must not store or hand out what Google answered.
   */
  private generation = 0;
  /** Sign-in, refresh, disconnect and client changes run one at a time, so their writes never interleave. */
  private queue: Promise<unknown> = Promise.resolve();

  public constructor(options: GoogleConnectionOptions) {
    this.secrets = options.secrets;
    this.settings = options.settings;
    this.http = {
      endpoints: options.endpoints ?? GOOGLE_ENDPOINTS,
      fetch: options.fetch ?? globalThis.fetch,
      timeoutMs: options.timeoutMs ?? 10_000
    };
    this.now = options.now ?? Date.now;
    this.stateLifetimeMs = options.stateLifetimeMs ?? 10 * 60_000;
  }

  public get endpoints(): GoogleEndpoints {
    return this.http.endpoints;
  }

  public async status(): Promise<GoogleConnectionStatus> {
    const settings = await this.settings.read();
    const secret = await this.secrets.read("google.client_secret");
    const connection = settings.connection;
    const live = connection?.state === "connected" && Boolean(await this.secrets.read("google.refresh_token"));
    return {
      state: !settings.client_id || !secret ? "not_set_up"
        : !connection ? "ready_to_connect"
          : live ? "connected" : "reconnect_needed",
      ...(settings.client_id ? { client_id: settings.client_id } : {}),
      client_secret: { configured: Boolean(secret), ...(secret ? { last_four: secret.slice(-4) } : {}) },
      ...(connection ? { email: connection.email, connected_at: connection.connected_at } : {}),
      permissions: { send_mail: Boolean(live && connection?.scopes.includes(GMAIL_SEND_SCOPE)) },
      test_mode: this.http.endpoints.test
    };
  }

  /** Saves the client the installer made in Google Cloud. A different client ID ends the current connection. */
  public async saveClient(input: { client_id: string; client_secret?: string }): Promise<GoogleConnectionStatus> {
    const clientId = clean(input.client_id, "client ID");
    const clientSecret = input.client_secret === undefined ? undefined : clean(input.client_secret, "client secret");
    const changes = async (): Promise<boolean> => {
      const previous = (await this.settings.read()).client_id;
      const changed = previous !== undefined && previous !== clientId;
      if ((changed || !(await this.secrets.read("google.client_secret"))) && !clientSecret) {
        throw new GoogleConnectorError("setup_incomplete", "Paste the client secret that belongs to this client ID.", 422);
      }
      return changed;
    };
    // Checked once before waiting in line, so a sign-in or refresh already under way is cut off now.
    if (await changes()) this.supersede();
    return this.exclusive(async () => {
      if (await changes()) {
        this.supersede();
        await this.endConnection();
      }
      if (clientSecret) await this.secrets.write("google.client_secret", clientSecret);
      await this.updateSettings((settings) => ({ ...settings, client_id: clientId }));
      return this.status();
    });
  }

  /**
   * Starts the sign-in. `binding` ties it to the owner's Admin session, so the
   * answer from Google is accepted only in the browser that asked.
   */
  public async begin(input: { redirect_uri: string; binding: string }): Promise<{ url: string; expires_at: string }> {
    const settings = await this.settings.read();
    if (!settings.client_id || !(await this.secrets.read("google.client_secret"))) {
      throw new GoogleConnectorError("setup_incomplete", "Add the Google client ID and client secret in Settings first.", 422);
    }
    const redirect = checkGoogleRedirectUri(input.redirect_uri);
    if (!redirect.ok) throw new GoogleConnectorError("redirect_address", `${redirect.problem} ${redirect.fix}`, 422);
    const now = this.now();
    for (const [nonce, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(nonce);
    }
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
    const pkce = createGooglePkce();
    const nonce = randomUUID();
    const expiresAt = now + this.stateLifetimeMs;
    this.pending.set(nonce, {
      verifier: pkce.verifier,
      redirectUri: redirect.uri,
      clientId: settings.client_id,
      binding: hashed(input.binding),
      expiresAt
    });
    const state = signGoogleToken(await googleSigningKey(this.secrets), STATE_PURPOSE, JSON.stringify({ n: nonce, e: expiresAt }));
    return {
      url: googleAuthorizationUrl({
        endpoints: this.http.endpoints,
        clientId: settings.client_id,
        redirectUri: redirect.uri,
        scopes: [...GOOGLE_IDENTITY_SCOPES, GMAIL_SEND_SCOPE],
        state,
        challenge: pkce.challenge
      }),
      expires_at: new Date(expiresAt).toISOString()
    };
  }

  /** Finishes the sign-in with what Google sent back to the redirect address. */
  public complete(input: {
    state: string;
    code?: string;
    error?: string;
    binding: string;
  }): Promise<GoogleConnectionStatus> {
    const generation = this.generation;
    return this.exclusive(() => this.finishSignIn(input, generation));
  }

  private async finishSignIn(
    input: { state: string; code?: string; error?: string; binding: string },
    generation: number
  ): Promise<GoogleConnectionStatus> {
    const pending = await this.takePending(input.state, input.binding);
    if (input.error || !input.code) {
      throw new GoogleConnectorError(
        "authorization_denied",
        "The Google account was not connected, because access was not allowed on Google's screen. Nothing was changed.",
        409
      );
    }
    const settings = await this.settings.read();
    const clientSecret = await this.secrets.read("google.client_secret");
    if (settings.client_id !== pending.clientId || !clientSecret) {
      throw new GoogleConnectorError("authorization_expired", EXPIRED, 409);
    }
    const exchanged = await exchangeGoogleCode(this.http, {
      clientId: pending.clientId,
      clientSecret,
      redirectUri: pending.redirectUri,
      code: input.code,
      verifier: pending.verifier
    });
    if (!exchanged.ok) throw this.tokenFailure(exchanged.failure, "authorization_expired", EXPIRED);
    const { accessToken, refreshToken, scopes, expiresInSeconds } = exchanged.grant;
    if (!refreshToken) {
      throw new GoogleConnectorError(
        "permission_missing",
        "Google did not give lasting access, so mail could not be sent later. Choose Connect again and allow access when asked.",
        409
      );
    }
    if (!scopes.includes(GMAIL_SEND_SCOPE)) {
      await revokeGoogleToken(this.http, refreshToken);
      throw new GoogleConnectorError(
        "permission_missing",
        "The box that lets OpenRegulars send email was not ticked on Google's screen. Choose Connect again and tick it.",
        409
      );
    }
    const email = await fetchGoogleAccountEmail(this.http, accessToken);
    if (!email) {
      await revokeGoogleToken(this.http, refreshToken);
      throw new GoogleConnectorError("google_unavailable", UNAVAILABLE, 503);
    }
    const replaced = settings.connection && settings.connection.email !== email
      ? await this.secrets.read("google.refresh_token")
      : undefined;
    if (generation !== this.generation) {
      // The owner disconnected or changed the client while Google was answering.
      await revokeGoogleToken(this.http, refreshToken);
      throw new GoogleConnectorError("authorization_expired", EXPIRED, 409);
    }
    this.supersede();
    const connected = this.generation;
    await this.secrets.write("google.refresh_token", refreshToken);
    await this.updateSettings((current) => ({
      ...current,
      connection: { email, scopes, connected_at: new Date(this.now()).toISOString(), state: "connected" }
    }));
    // Not kept if a disconnect arrived during the two writes; it runs next and removes what they stored.
    if (connected === this.generation) {
      this.access = { token: accessToken, expiresAt: this.now() + expiresInSeconds * 1000 };
    }
    // A different account's old access is no longer needed. The same account's is left alone:
    // revoking it could end the access that was just granted.
    if (replaced) await revokeGoogleToken(this.http, replaced);
    return this.status();
  }

  /** An access token for the connected account, refreshed when it is about to run out. */
  public accessToken(): Promise<string> {
    if (this.access && this.access.expiresAt - 60_000 > this.now()) return Promise.resolve(this.access.token);
    if (!this.refreshing) {
      const generation = this.generation;
      const refreshing: Promise<string> = this.exclusive(() => this.refresh(generation)).finally(() => {
        if (this.refreshing === refreshing) this.refreshing = undefined;
      });
      this.refreshing = refreshing;
    }
    return this.refreshing;
  }

  /** Called when Google answers 401 for a token that looked valid. */
  public forgetAccessToken(token: string): void {
    if (this.access?.token === token) this.access = undefined;
  }

  /** Forgets the connection, then asks Google to end the access. It is forgotten whether or not Google answers. */
  public disconnect(): Promise<{ revoked: boolean }> {
    this.supersede();
    return this.exclusive(() => this.endConnection());
  }

  /** Cuts off everything under way: nothing started before this may store or return a token. */
  private supersede(): void {
    this.generation += 1;
    this.access = undefined;
    this.refreshing = undefined;
    this.pending.clear();
  }

  /** Removes the token from this server first, so nothing can use it while Google is being asked to revoke it. */
  private async endConnection(): Promise<{ revoked: boolean }> {
    const refreshToken = await this.secrets.read("google.refresh_token");
    await this.secrets.remove("google.refresh_token");
    await this.updateSettings(({ connection: _connection, ...rest }) => rest);
    this.access = undefined;
    return { revoked: refreshToken ? await revokeGoogleToken(this.http, refreshToken) : false };
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async refresh(generation: number): Promise<string> {
    if (generation !== this.generation) throw new GoogleConnectorError("reconnect_needed", ENDED, 409);
    const settings = await this.settings.read();
    const clientSecret = await this.secrets.read("google.client_secret");
    const refreshToken = await this.secrets.read("google.refresh_token");
    if (!settings.client_id || !clientSecret || !settings.connection) {
      throw new GoogleConnectorError("setup_incomplete", "No mail account is connected. Connect one in Settings.", 409);
    }
    if (settings.connection.state !== "connected" || !refreshToken) {
      throw new GoogleConnectorError("reconnect_needed", RECONNECT, 409);
    }
    const refreshed = await refreshGoogleToken(this.http, {
      clientId: settings.client_id,
      clientSecret,
      refreshToken
    });
    // Whatever Google answered belongs to a connection that has since ended, so it is dropped.
    if (generation !== this.generation) throw new GoogleConnectorError("reconnect_needed", ENDED, 409);
    if (!refreshed.ok) {
      if (refreshed.failure === "invalid_grant") {
        // Only this answer means the token is dead. Anything else may pass, so the token is kept.
        this.access = undefined;
        await this.secrets.remove("google.refresh_token");
        await this.updateSettings((current) => current.connection
          ? { ...current, connection: { ...current.connection, state: "reconnect_needed" } }
          : current);
      }
      throw this.tokenFailure(refreshed.failure, "reconnect_needed", RECONNECT);
    }
    this.access = {
      token: refreshed.grant.accessToken,
      expiresAt: this.now() + refreshed.grant.expiresInSeconds * 1000
    };
    return this.access.token;
  }

  private async takePending(state: string, binding: string): Promise<PendingAuthorization> {
    const payload = readGoogleToken(await googleSigningKey(this.secrets), STATE_PURPOSE, state);
    // Only this server can have signed the payload, so it is JSON of the shape begin() wrote.
    const { n: nonce, e: expiresAt } = payload ? JSON.parse(payload) as { n: string; e: number } : { n: "", e: 0 };
    const pending = this.pending.get(nonce);
    // Removed before anything else, so one answer from Google can be used once.
    this.pending.delete(nonce);
    if (!pending || expiresAt <= this.now() || pending.binding !== hashed(binding)) {
      throw new GoogleConnectorError("authorization_expired", EXPIRED, 409);
    }
    return pending;
  }

  private tokenFailure(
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

  private async updateSettings(change: (settings: GmailSettings) => GmailSettings): Promise<void> {
    await this.settings.write(change(await this.settings.read()));
  }
}
