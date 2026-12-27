import { createHash, randomUUID } from "node:crypto";
import { GOOGLE_ENDPOINTS, type GoogleEndpoints } from "./endpoints.js";
import {
  GoogleConnectorError,
  type GmailSettings,
  type GmailSettingsStore,
  type GoogleSecretStore
} from "./interfaces.js";
import {
  GOOGLE_IDENTITY_SCOPES,
  createGooglePkce,
  googleAuthorizationUrl,
  refreshGoogleToken,
  type GoogleHttp
} from "./oauth.js";
import {
  googleConnectionStatus,
  googleScopesToRequest,
  type GoogleConnectionStatus,
  type GooglePermission
} from "./permissions.js";
import { checkGoogleRedirectUri } from "./redirect-uri.js";
import { EXPIRED, endGoogleAccess, handBack, redeemGoogleCode, tokenFailure, type GoogleSignIn } from "./sign-in.js";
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

/** `notice` tells the owner what they have to finish at Google themselves. */
export type GoogleConnectionResult = GoogleConnectionStatus & { notice?: string };

export interface GoogleDisconnectResult {
  revoked: boolean;
  notice?: string;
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
const RECONNECT = "Google ended the connection to the mail account. Open Settings and choose Connect again.";
const NOT_CONNECTED_YET =
  "The mail account could not be saved on this server, so it was not connected. Open Settings and choose Connect again.";
const NOT_REMOVED = "The mail account could not be fully removed from this server. Choose Disconnect again.";
const NOT_READ = "The saved connection could not be read, so the mail account is still connected. Choose Disconnect again.";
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
  private access: { token: string; email: string; expiresAt: number } | undefined;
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
    return googleConnectionStatus({
      settings: await this.settings.read(),
      clientSecret: await this.secrets.read("google.client_secret"),
      hasRefreshToken: Boolean(await this.secrets.read("google.refresh_token")),
      testMode: this.http.endpoints.test
    });
  }

  /** Saves the client the installer made in Google Cloud. A different client ID ends the current connection. */
  public async saveClient(input: { client_id: string; client_secret?: string }): Promise<GoogleConnectionResult> {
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
      let ended: GoogleDisconnectResult | undefined;
      if (await changes()) {
        this.supersede();
        ended = await this.endConnection();
      }
      if (clientSecret) await this.secrets.write("google.client_secret", clientSecret);
      await this.updateSettings((settings) => ({ ...settings, client_id: clientId }));
      return this.result(ended?.notice);
    });
  }

  /**
   * Starts the sign-in, and is also the "Allow" link for a permission that is
   * missing. `binding` ties it to the owner's Admin session, so the answer from
   * Google is accepted only in the browser that asked. Sending is asked for
   * unless `permissions` says otherwise; both can be asked for at once.
   */
  public async begin(input: {
    redirect_uri: string;
    binding: string;
    permissions?: readonly GooglePermission[];
  }): Promise<{ url: string; expires_at: string }> {
    const settings = await this.settings.read();
    if (!settings.client_id || !(await this.secrets.read("google.client_secret"))) {
      throw new GoogleConnectorError("setup_incomplete", "Add the Google client ID and client secret in Settings first.", 422);
    }
    // Also set when the owner has to connect again, so what they allowed before is asked for again.
    const current = settings.connection;
    const scopes = googleScopesToRequest(input.permissions ?? ["send_mail"], current?.scopes ?? []);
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
        scopes: [...GOOGLE_IDENTITY_SCOPES, ...scopes],
        state,
        challenge: pkce.challenge,
        // Adding a permission is for the account already connected, so Google offers that one first.
        ...(current ? { loginHint: current.email } : {})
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
  }): Promise<GoogleConnectionResult> {
    const generation = this.generation;
    return this.exclusive(() => this.finishSignIn(input, generation));
  }

  private async finishSignIn(
    input: { state: string; code?: string; error?: string; binding: string },
    generation: number
  ): Promise<GoogleConnectionResult> {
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
    const signIn = await redeemGoogleCode(this.http, {
      clientId: pending.clientId,
      clientSecret,
      redirectUri: pending.redirectUri,
      code: input.code,
      verifier: pending.verifier
    });
    if (generation !== this.generation) {
      // The owner disconnected or changed the client while Google was answering.
      throw await handBack(this.http, [signIn.refreshToken], new GoogleConnectorError("authorization_expired", EXPIRED, 409));
    }
    this.supersede();
    const connected = this.generation;
    const replaced = await this.replaceConnection(signIn, pending.clientId);
    // Not kept if a disconnect arrived while this was saved; it runs next and removes what was stored.
    if (connected === this.generation) this.keepAccess(signIn.accessToken, signIn.email, signIn.expiresInSeconds);
    // A different account's old access is no longer needed. The same account's is left alone:
    // revoking it could end the access that was just granted.
    return this.result(replaced ? await endGoogleAccess(this.http, [replaced]) : undefined);
  }

  /**
   * Saves a new sign-in and returns another account's token that it replaced.
   * The address and its token are stored together, and only while the client
   * that issued them is still the one in Settings: another server may have
   * changed it. Otherwise nothing is stored and the new token is handed back.
   */
  private async replaceConnection(signIn: GoogleSignIn, clientId: string): Promise<string | undefined> {
    try {
      const previousEmail = (await this.settings.read()).connection?.email;
      const previous = await this.secrets.read("google.refresh_token");
      await this.settings.update((current) => {
        if (current.client_id !== clientId) throw new GoogleConnectorError("authorization_expired", EXPIRED, 409);
        return {
          ...current,
          connection: {
            id: randomUUID(), email: signIn.email, scopes: signIn.scopes,
            connected_at: new Date(this.now()).toISOString(), state: "connected"
          }
        };
      }, signIn.refreshToken);
      return previousEmail && previousEmail !== signIn.email ? previous : undefined;
    } catch (error) {
      throw await handBack(this.http, [signIn.refreshToken], error instanceof GoogleConnectorError
        ? error
        : new GoogleConnectorError("not_saved", NOT_CONNECTED_YET, 500));
    }
  }

  /**
   * True while mail can leave from this address, and, when a token is given,
   * while that is the token to use. It reads memory only, and turns false the
   * moment a disconnect or a change of account begins.
   */
  public isConnectedAs(email: string, token?: string): boolean {
    return this.access?.email === email && (token === undefined || this.access.token === token);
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
  public disconnect(): Promise<GoogleDisconnectResult> {
    this.supersede();
    return this.exclusive(() => this.endConnection());
  }

  /** Ends every sign-in that is not finished yet, such as when its client is being replaced. Waits for nothing. */
  public cancelSignIns(): void {
    this.supersede();
  }

  /** Cuts off everything under way: nothing started before this may store or return a token. */
  private supersede(): void {
    this.generation += 1;
    this.access = undefined;
    this.refreshing = undefined;
    this.pending.clear();
  }

  /**
   * Removes the token from this server first, so nothing can use it while
   * Google is being asked to revoke it. Google is asked even if a removal
   * failed: the owner wanted the access to end.
   */
  private async endConnection(): Promise<GoogleDisconnectResult> {
    const refreshToken = await this.secrets.read("google.refresh_token").catch(() => {
      throw new GoogleConnectorError("not_saved", NOT_READ, 500);
    });
    let removed = true;
    const failed = (): void => { removed = false; };
    await this.secrets.remove("google.refresh_token").catch(failed);
    await this.updateSettings(({ connection: _connection, ...rest }) => rest).catch(failed);
    const notice = refreshToken ? await endGoogleAccess(this.http, [refreshToken]) : undefined;
    if (!removed) throw new GoogleConnectorError("not_saved", notice ? `${NOT_REMOVED} ${notice}` : NOT_REMOVED, 500);
    return { revoked: refreshToken !== undefined && !notice, ...(notice ? { notice } : {}) };
  }

  private async result(notice: string | undefined): Promise<GoogleConnectionResult> {
    return { ...await this.status(), ...(notice ? { notice } : {}) };
  }

  private keepAccess(token: string, email: string, expiresInSeconds: number): void {
    this.access = { token, email, expiresAt: this.now() + expiresInSeconds * 1000 };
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
        // Another server may have connected again meanwhile. That newer token was not refused, so it stays.
        const refused = settings.connection.id;
        await this.settings.update((current) => {
          if (!current.connection || current.connection.id !== refused) throw new GoogleConnectorError("reconnect_needed", ENDED, 409);
          return { ...current, connection: { ...current.connection, state: "reconnect_needed" } };
        }, null);
      }
      throw tokenFailure(refreshed.failure, "reconnect_needed", RECONNECT);
    }
    this.keepAccess(refreshed.grant.accessToken, settings.connection.email, refreshed.grant.expiresInSeconds);
    return refreshed.grant.accessToken;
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

  private async updateSettings(change: (settings: GmailSettings) => GmailSettings): Promise<void> {
    await this.settings.update(change);
  }
}
