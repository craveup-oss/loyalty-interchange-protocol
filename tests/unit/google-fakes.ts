import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  GOOGLE_TEST_ACKNOWLEDGEMENT,
  resolveGoogleEndpoints,
  type GmailSettings,
  type GmailSettingsStore,
  type GoogleEndpoints,
  type GoogleSecretName,
  type GoogleSecretStore
} from "@loyalty-interchange/server";

export class MemorySecretStore implements GoogleSecretStore {
  public readonly values = new Map<GoogleSecretName, string>();

  public async read(name: GoogleSecretName): Promise<string | undefined> {
    return this.values.get(name);
  }

  public async write(name: GoogleSecretName, value: string): Promise<void> {
    this.values.set(name, value);
  }

  public async remove(name: GoogleSecretName): Promise<void> {
    this.values.delete(name);
  }
}

export class MemorySettingsStore implements GmailSettingsStore {
  public current: GmailSettings;

  private readonly secrets: MemorySecretStore;

  public constructor(initial: GmailSettings = {}, secrets = new MemorySecretStore()) {
    this.secrets = secrets;
    this.current = structuredClone(initial);
  }

  public async read(): Promise<GmailSettings> {
    return structuredClone(this.current);
  }

  public async update(change: (current: GmailSettings) => GmailSettings, refreshToken?: string | null): Promise<GmailSettings> {
    this.current = structuredClone(change(structuredClone(this.current)));
    if (refreshToken === null) this.secrets.values.delete("google.refresh_token");
    else if (refreshToken !== undefined) this.secrets.values.set("google.refresh_token", refreshToken);
    return structuredClone(this.current);
  }

  /** What the Settings screen does when the owner saves a field. */
  public async write(settings: GmailSettings): Promise<void> {
    this.current = structuredClone(settings);
  }
}

export const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";

/** What the fake does with the next request to the send endpoint. */
export type SendBehaviour =
  | "accept"
  | "accept_then_drop"
  | "accept_unreadable"
  | "hang"
  | { status: number; reason?: string };

export interface SentMessage {
  id: string;
  raw: string;
}

/**
 * Imitates Google's consent screen, token endpoint, revocation, userinfo and
 * the Gmail send endpoint closely enough to refuse a wrong client secret,
 * redirect address, PKCE verifier, or token.
 */
export class FakeGoogle {
  public readonly clientId = "1234567890-fixture.apps.googleusercontent.com";
  public readonly clientSecret = "fixture-client-secret";
  public accountEmail = "owner@example.test";
  public redirectUris: string[] = [];
  /** Scopes the owner leaves ticked on the consent screen; undefined grants what was asked. */
  public grantedScopes: string[] | undefined;
  public denyConsent = false;
  public omitRefreshToken = false;
  public refuseRefresh = false;
  public tokenEndpointStatus: number | undefined;
  public accessTokenLifetimeSeconds = 3600;
  public sendBehaviours: SendBehaviour[] = [];
  public readonly sent: SentMessage[] = [];
  public readonly requests = { authorization: 0, token: 0, refresh: 0, revoke: 0, userinfo: 0, send: 0 };
  public readonly revoked: string[] = [];
  public lastAuthorization: URLSearchParams | undefined;
  public readonly issuedAccessTokens: string[] = [];
  public readonly issuedRefreshTokens: string[] = [];

  private readonly codes = new Map<string, { challenge: string; redirectUri: string; scope: string }>();
  private readonly refreshTokens = new Map<string, string>();
  private readonly accessTokens = new Map<string, { scope: string; expiresAt: number }>();
  private readonly hanging = new Set<ServerResponse>();
  private readonly pauses = new Map<string, { reached: () => void; gate: Promise<void> }>();
  private server: Server | undefined;
  private origin = "";

  public async start(): Promise<GoogleEndpoints> {
    const server = createServer((request, response) => {
      this.route(request, response).catch(() => {
        response.statusCode = 500;
        response.end();
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return resolveGoogleEndpoints({ testBaseUrl: this.origin, acknowledgement: GOOGLE_TEST_ACKNOWLEDGEMENT });
  }

  public async stop(): Promise<void> {
    for (const response of this.hanging) response.destroy();
    const server = this.server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Plays the owner pressing "Allow": follows the consent address and returns what Google sends back. */
  public async consent(authorizationUrl: string): Promise<{ state: string; code?: string; error?: string }> {
    const response = await fetch(authorizationUrl, { redirect: "manual" });
    const location = response.headers.get("location");
    if (response.status !== 302 || !location) {
      throw new Error(`Fake Google refused the consent request: ${await response.text()}`);
    }
    const returned = new URL(location).searchParams;
    const code = returned.get("code");
    const error = returned.get("error");
    return { state: returned.get("state") ?? "", ...(code ? { code } : {}), ...(error ? { error } : {}) };
  }

  /** Ends every access token, as time passing would. */
  public expireAccessTokens(): void {
    this.accessTokens.clear();
  }

  /** Ends every refresh token, as the owner removing access in their Google Account would. */
  public endRefreshTokens(): void {
    this.refreshTokens.clear();
  }

  public hasRefreshToken(token: string): boolean {
    return this.refreshTokens.has(token);
  }

  /** Refresh tokens Google would still honour. */
  public liveRefreshTokens(): string[] {
    return [...this.refreshTokens.keys()];
  }

  public acceptsAccessToken(token: string): boolean {
    return (this.accessTokens.get(token)?.expiresAt ?? 0) > Date.now();
  }

  /**
   * Holds the next request to one endpoint after it has arrived, so a test can
   * do something else while Google is "still answering".
   */
  public pause(path: "/token" | "/revoke"): { reached: Promise<void>; resume: () => void } {
    let reached = (): void => undefined;
    let resume = (): void => undefined;
    const arrived = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    this.pauses.set(path, { reached, gate });
    return { reached: arrived, resume };
  }

  private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", this.origin);
    if (request.method === "GET" && url.pathname === "/o/oauth2/v2/auth") return this.authorize(url, response);
    if (request.method === "POST" && (url.pathname === "/token" || url.pathname === "/revoke")) {
      const body = await form(request);
      const pause = this.pauses.get(url.pathname);
      if (pause) {
        this.pauses.delete(url.pathname);
        pause.reached();
        await pause.gate;
      }
      return url.pathname === "/token" ? this.token(body, response) : this.revoke(body, response);
    }
    if (request.method === "GET" && url.pathname === "/v1/userinfo") return this.userinfo(request, response);
    if (request.method === "POST" && url.pathname === "/gmail/v1/users/me/messages/send") {
      return this.send(request, response);
    }
    json(response, 404, { error: "not_found" });
  }

  private authorize(url: URL, response: ServerResponse): void {
    this.requests.authorization += 1;
    const query = url.searchParams;
    this.lastAuthorization = query;
    const redirectUri = query.get("redirect_uri") ?? "";
    const problem =
      query.get("client_id") !== this.clientId ? "invalid_client"
        : !this.redirectUris.includes(redirectUri) ? "redirect_uri_mismatch"
          : query.get("response_type") !== "code" ? "unsupported_response_type"
            : query.get("code_challenge_method") !== "S256" || !query.get("code_challenge") ? "invalid_request"
              : undefined;
    if (problem) return json(response, 400, { error: problem });
    const back = new URL(redirectUri);
    back.searchParams.set("state", query.get("state") ?? "");
    if (this.denyConsent) {
      back.searchParams.set("error", "access_denied");
    } else {
      const asked = (query.get("scope") ?? "").split(" ").filter(Boolean);
      const scope = asked.filter((value) => !this.grantedScopes || this.grantedScopes.includes(value)).join(" ");
      const code = `fake-code-${randomUUID()}`;
      this.codes.set(code, { challenge: query.get("code_challenge") ?? "", redirectUri, scope });
      back.searchParams.set("code", code);
    }
    response.writeHead(302, { location: back.toString() });
    response.end();
  }

  private token(body: URLSearchParams, response: ServerResponse): void {
    if (this.tokenEndpointStatus) return json(response, this.tokenEndpointStatus, { error: "temporarily_unavailable" });
    if (body.get("client_id") !== this.clientId || body.get("client_secret") !== this.clientSecret) {
      return json(response, 401, { error: "invalid_client", error_description: "Unauthorized" });
    }
    if (body.get("grant_type") === "authorization_code") {
      this.requests.token += 1;
      const code = this.codes.get(body.get("code") ?? "");
      this.codes.delete(body.get("code") ?? "");
      const challenge = createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url");
      if (!code || code.redirectUri !== body.get("redirect_uri") || code.challenge !== challenge) {
        return json(response, 400, { error: "invalid_grant", error_description: "Bad Request" });
      }
      const refreshToken = `fake-refresh-${randomUUID()}`;
      if (!this.omitRefreshToken) {
        this.refreshTokens.set(refreshToken, code.scope);
        this.issuedRefreshTokens.push(refreshToken);
      }
      return json(response, 200, {
        access_token: this.issueAccessToken(code.scope),
        expires_in: this.accessTokenLifetimeSeconds,
        ...(this.omitRefreshToken ? {} : { refresh_token: refreshToken }),
        scope: code.scope,
        token_type: "Bearer"
      });
    }
    if (body.get("grant_type") === "refresh_token") {
      this.requests.refresh += 1;
      const scope = this.refreshTokens.get(body.get("refresh_token") ?? "");
      if (scope === undefined || this.refuseRefresh) {
        return json(response, 400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
      }
      return json(response, 200, {
        access_token: this.issueAccessToken(scope),
        expires_in: this.accessTokenLifetimeSeconds,
        scope,
        token_type: "Bearer"
      });
    }
    json(response, 400, { error: "unsupported_grant_type" });
  }

  private revoke(body: URLSearchParams, response: ServerResponse): void {
    this.requests.revoke += 1;
    const token = body.get("token") ?? "";
    if (!this.refreshTokens.delete(token)) return json(response, 400, { error: "invalid_token" });
    this.accessTokens.clear();
    this.revoked.push(token);
    json(response, 200, {});
  }

  private userinfo(request: IncomingMessage, response: ServerResponse): void {
    this.requests.userinfo += 1;
    if (!this.bearer(request)) return json(response, 401, { error: "invalid_token" });
    json(response, 200, { sub: "fake-subject-1", email: this.accountEmail, email_verified: true });
  }

  private async send(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.requests.send += 1;
    const body = await text(request);
    const token = this.bearer(request);
    if (!token) return googleError(response, 401, "authError", "Invalid Credentials");
    if (!token.scope.split(" ").includes(SEND_SCOPE)) {
      return googleError(response, 403, "insufficientPermissions", "Request had insufficient authentication scopes.");
    }
    const behaviour = this.sendBehaviours.shift() ?? "accept";
    if (behaviour === "hang") {
      this.hanging.add(response);
      return;
    }
    if (typeof behaviour === "object") {
      return googleError(response, behaviour.status, behaviour.reason ?? "backendError", "Scripted failure");
    }
    const raw = (JSON.parse(body) as { raw?: unknown }).raw;
    if (typeof raw !== "string" || !/^[A-Za-z0-9_-]+$/.test(raw)) {
      return googleError(response, 400, "badRequest", "'raw' RFC822 payload message string or uploading message via /upload/* URL required");
    }
    const message = { id: `fake-message-${this.sent.length + 1}`, raw: Buffer.from(raw, "base64url").toString("utf8") };
    this.sent.push(message);
    if (behaviour === "accept_then_drop") {
      response.destroy();
      return;
    }
    if (behaviour === "accept_unreadable") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html>proxy page</html>");
      return;
    }
    json(response, 200, { id: message.id, threadId: `fake-thread-${this.sent.length}`, labelIds: ["SENT"] });
  }

  private bearer(request: IncomingMessage): { scope: string } | undefined {
    const header = request.headers.authorization ?? "";
    const token = this.accessTokens.get(header.replace(/^Bearer /, ""));
    return header.startsWith("Bearer ") && token && token.expiresAt > Date.now() ? token : undefined;
  }

  private issueAccessToken(scope: string): string {
    const token = `fake-access-${randomUUID()}`;
    this.issuedAccessTokens.push(token);
    this.accessTokens.set(token, { scope, expiresAt: Date.now() + this.accessTokenLifetimeSeconds * 1000 });
    return token;
  }
}

async function text(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function form(request: IncomingMessage): Promise<URLSearchParams> {
  return new URLSearchParams(await text(request));
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function googleError(response: ServerResponse, status: number, reason: string, message: string): void {
  json(response, status, { error: { code: status, message, errors: [{ domain: "global", reason, message }] } });
}

/** An in-memory state store that keeps revisions like the real ones, and can be told to fail a save. */
export class MemoryStateStore<T> {
  public failNextSave = false;
  public saves = 0;
  private held: { started: () => void; gate: Promise<void> } | undefined;
  private saved: { state: T; revision: number } | null = null;

  public async load(): Promise<{ state: T; revision: number } | null> {
    return this.saved ? structuredClone(this.saved) : null;
  }

  /** Makes the next save stop until released. */
  public holdNextSave(): { started: Promise<void>; release: () => void } {
    let started = (): void => undefined;
    let release = (): void => undefined;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.held = { started, gate };
    return { started: begun, release };
  }

  public async save(state: T, expectedRevision?: number): Promise<number> {
    const held = this.held;
    this.held = undefined;
    if (held) {
      held.started();
      await held.gate;
    }
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new Error("disk full");
    }
    const current = this.saved?.revision ?? 0;
    if (expectedRevision !== undefined && expectedRevision !== current) throw new Error("revision conflict");
    this.saved = { state: structuredClone(state), revision: current + 1 };
    this.saves += 1;
    return current + 1;
  }

  public async clear(): Promise<void> {
    this.saved = null;
  }

  public async close(): Promise<void> {
    return undefined;
  }
}
