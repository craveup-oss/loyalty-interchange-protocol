import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GMAIL_SEND_SCOPE,
  GoogleConnection,
  GoogleConnectorError,
  type GoogleEndpoints
} from "@loyalty-interchange/server";
import { FakeGoogle, MemorySecretStore, MemorySettingsStore } from "./google-fakes.js";

const REDIRECT = "http://127.0.0.1:8080/admin/api/v1/google/callback";
const SESSION = "admin-session-1";

describe("connecting a Google account", () => {
  let google: FakeGoogle;
  let endpoints: GoogleEndpoints;
  let secrets: MemorySecretStore;
  let settings: MemorySettingsStore;
  let clock: number;
  let connection: GoogleConnection;

  const makeConnection = (): GoogleConnection =>
    new GoogleConnection({ secrets, settings, endpoints, now: () => clock });

  const connect = async (target = connection): Promise<void> => {
    const { url } = await target.begin({ redirect_uri: REDIRECT, binding: SESSION });
    await target.complete({ ...(await google.consent(url)), binding: SESSION });
  };

  const failure = async (action: Promise<unknown>): Promise<GoogleConnectorError> => {
    const error = await action.then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(GoogleConnectorError);
    return error as GoogleConnectorError;
  };

  beforeEach(async () => {
    google = new FakeGoogle();
    google.redirectUris = [REDIRECT];
    endpoints = await google.start();
    secrets = new MemorySecretStore();
    settings = new MemorySettingsStore();
    clock = Date.parse("2026-12-01T10:00:00.000Z");
    connection = makeConnection();
    await connection.saveClient({ client_id: google.clientId, client_secret: google.clientSecret });
  });

  afterEach(async () => {
    await google.stop();
  });

  it("reports each step of setup without ever returning a secret", async () => {
    const fresh = new GoogleConnection({ secrets: new MemorySecretStore(), settings: new MemorySettingsStore(), endpoints });
    expect(await fresh.status()).toEqual({
      state: "not_set_up", client_secret: { configured: false }, permissions: { send_mail: false }, test_mode: true
    });
    expect((await failure(fresh.begin({ redirect_uri: REDIRECT, binding: SESSION }))).code).toBe("setup_incomplete");
    expect((await failure(fresh.saveClient({ client_id: google.clientId }))).message).toMatch(/client secret/);
    expect((await failure(fresh.saveClient({ client_id: "has space", client_secret: "x" }))).status).toBe(422);
    expect((await failure(fresh.accessToken())).code).toBe("setup_incomplete");

    expect(await connection.status()).toMatchObject({
      state: "ready_to_connect", client_id: google.clientId, client_secret: { configured: true, last_four: "cret" }
    });
    await connect();
    const status = await connection.status();
    expect(status).toMatchObject({
      state: "connected", email: "owner@example.test", permissions: { send_mail: true }, connected_at: "2026-12-01T10:00:00.000Z"
    });
    const stored = await secrets.read("google.refresh_token");
    expect(stored).toBeTruthy();
    expect(JSON.stringify(status)).not.toContain(google.clientSecret);
    expect(JSON.stringify(status)).not.toContain(stored);
    // Neither the secret nor a token is written with the ordinary settings.
    expect(JSON.stringify(settings.current)).not.toContain(google.clientSecret);
    expect(JSON.stringify(settings.current)).not.toContain(stored);
  });

  it("asks Google for identity and sending only, with offline access, PKCE and a signed state", async () => {
    const { url } = await connection.begin({ redirect_uri: REDIRECT, binding: SESSION });
    const query = new URL(url).searchParams;
    expect(query.get("scope")).toBe(`openid email ${GMAIL_SEND_SCOPE}`);
    expect(query.get("access_type")).toBe("offline");
    expect(query.get("prompt")).toBe("consent");
    expect(query.get("response_type")).toBe("code");
    expect(query.get("code_challenge_method")).toBe("S256");
    expect(query.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(query.get("redirect_uri")).toBe(REDIRECT);
    expect(query.get("state")).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(url).not.toContain(google.clientSecret);
  });

  it("refuses to start with an address Google would reject, and says what to fix", async () => {
    const error = await failure(connection.begin({ redirect_uri: "http://192.168.1.20:3000/admin/api/v1/google/callback", binding: SESSION }));
    expect(error.code).toBe("redirect_address");
    expect(error.message).toMatch(/domain name/);
    expect(google.requests.authorization).toBe(0);
  });

  it("accepts Google's answer once, only in the session that asked, and only in time", async () => {
    const first = await connection.begin({ redirect_uri: REDIRECT, binding: SESSION });
    const answer = await google.consent(first.url);
    expect((await failure(connection.complete({ ...answer, binding: "another-session" }))).code).toBe("authorization_expired");
    // The failed attempt used up the state.
    expect((await failure(connection.complete({ ...answer, binding: SESSION }))).code).toBe("authorization_expired");

    const second = await google.consent((await connection.begin({ redirect_uri: REDIRECT, binding: SESSION })).url);
    const [payload, signature] = second.state.split(".") as [string, string];
    const forged = `${Buffer.from(JSON.stringify({ n: "x", e: clock + 1e9 })).toString("base64url")}.${signature}`;
    expect((await failure(connection.complete({ ...second, state: forged, binding: SESSION }))).code).toBe("authorization_expired");
    expect(payload).toBeTruthy();
    await connection.complete({ ...second, binding: SESSION });
    expect((await failure(connection.complete({ ...second, binding: SESSION }))).code).toBe("authorization_expired");

    const late = await google.consent((await connection.begin({ redirect_uri: REDIRECT, binding: SESSION })).url);
    clock += 10 * 60_000 + 1;
    expect((await failure(connection.complete({ ...late, binding: SESSION }))).code).toBe("authorization_expired");
    expect((await failure(connection.complete({ state: "nonsense", code: "x", binding: SESSION }))).message).toMatch(/Start again/);
  });

  it("does not connect when the owner says no, unticks sending, or Google gives no lasting access", async () => {
    google.denyConsent = true;
    const denied = await google.consent((await connection.begin({ redirect_uri: REDIRECT, binding: SESSION })).url);
    expect((await failure(connection.complete({ ...denied, binding: SESSION }))).code).toBe("authorization_denied");
    google.denyConsent = false;

    google.grantedScopes = ["openid", "email"];
    const partial = await failure(connect());
    expect(partial.code).toBe("permission_missing");
    expect(partial.message).toMatch(/tick/);
    // The half-granted access is handed back to Google instead of being kept.
    expect(google.revoked).toHaveLength(1);
    google.grantedScopes = undefined;

    google.omitRefreshToken = true;
    expect((await failure(connect())).code).toBe("permission_missing");
    google.omitRefreshToken = false;

    expect((await connection.status()).state).toBe("ready_to_connect");
    expect(await secrets.read("google.refresh_token")).toBeUndefined();
  });

  it("explains a wrong client secret and an unreachable Google without changing anything", async () => {
    await secrets.write("google.client_secret", "wrong-secret");
    expect((await failure(connect())).code).toBe("client_rejected");
    await secrets.write("google.client_secret", google.clientSecret);

    google.tokenEndpointStatus = 503;
    const unavailable = await failure(connect());
    expect(unavailable.code).toBe("google_unavailable");
    expect(unavailable.status).toBe(503);
    google.tokenEndpointStatus = 418;
    expect((await failure(connect())).code).toBe("invalid_response");
    google.tokenEndpointStatus = undefined;

    const unreachable = new GoogleConnection({
      secrets, settings, endpoints, fetch: async () => { throw new TypeError("fetch failed"); }
    });
    const { url } = await unreachable.begin({ redirect_uri: REDIRECT, binding: SESSION });
    const answer = await google.consent(url);
    expect((await failure(unreachable.complete({ ...answer, binding: SESSION }))).code).toBe("google_unavailable");
    expect((await connection.status()).state).toBe("ready_to_connect");
  });

  it("keeps access tokens in memory and refreshes them when they run out", async () => {
    await connect();
    const first = await connection.accessToken();
    expect(await connection.accessToken()).toBe(first);
    expect(google.requests.refresh).toBe(0);

    clock += 3600_000;
    const [second, third] = await Promise.all([connection.accessToken(), connection.accessToken()]);
    expect(second).not.toBe(first);
    expect(third).toBe(second);
    // Two callers at once share one refresh.
    expect(google.requests.refresh).toBe(1);

    connection.forgetAccessToken("some-other-token");
    expect(await connection.accessToken()).toBe(second);
    connection.forgetAccessToken(second);
    expect(await connection.accessToken()).not.toBe(second);

    // After a restart only the refresh token is left, and it is enough.
    const restarted = makeConnection();
    expect((await restarted.status()).state).toBe("connected");
    expect(await restarted.accessToken()).toBeTruthy();
    for (const stored of [...secrets.values.values(), JSON.stringify(settings.current)]) {
      expect(stored).not.toContain(second);
    }
  });

  it("clears the token and asks to connect again when Google refuses a refresh", async () => {
    await connect();
    clock += 3600_000;
    google.refuseRefresh = true;
    const refused = await failure(connection.accessToken());
    expect(refused.code).toBe("reconnect_needed");
    expect(refused.message).toMatch(/Connect again/);
    expect(await secrets.read("google.refresh_token")).toBeUndefined();
    expect(await connection.status()).toMatchObject({
      state: "reconnect_needed", email: "owner@example.test", permissions: { send_mail: false }
    });
    // It stays that way without asking Google again.
    google.refuseRefresh = false;
    expect((await failure(connection.accessToken())).code).toBe("reconnect_needed");
    expect(google.requests.refresh).toBe(1);

    await connect();
    expect((await connection.status()).state).toBe("connected");
  });

  it("keeps the token when Google is only unreachable or rejects the client secret", async () => {
    await connect();
    clock += 3600_000;
    google.tokenEndpointStatus = 503;
    expect((await failure(connection.accessToken())).code).toBe("google_unavailable");
    google.tokenEndpointStatus = undefined;
    await secrets.write("google.client_secret", "wrong-secret");
    expect((await failure(connection.accessToken())).code).toBe("client_rejected");
    await secrets.write("google.client_secret", google.clientSecret);
    expect(await secrets.read("google.refresh_token")).toBeTruthy();
    expect((await connection.status()).state).toBe("connected");
    expect(await connection.accessToken()).toBeTruthy();
  });

  it("disconnects by asking Google to revoke, and forgets the connection either way", async () => {
    await connect();
    const token = await secrets.read("google.refresh_token");
    expect(await connection.disconnect()).toEqual({ revoked: true });
    expect(google.revoked).toEqual([token]);
    expect(await secrets.read("google.refresh_token")).toBeUndefined();
    expect(settings.current.connection).toBeUndefined();
    expect((await connection.status()).state).toBe("ready_to_connect");
    expect((await failure(connection.accessToken())).code).toBe("setup_incomplete");

    await connect();
    await google.stop();
    expect(await connection.disconnect()).toEqual({ revoked: false });
    expect(await secrets.read("google.refresh_token")).toBeUndefined();
    expect(settings.current.connection).toBeUndefined();
    expect(await connection.disconnect()).toEqual({ revoked: false });
  });

  it("disconnects when the client ID changes, and not when only the secret is replaced", async () => {
    await connect();
    await connection.saveClient({ client_id: google.clientId, client_secret: google.clientSecret });
    await connection.saveClient({ client_id: google.clientId });
    expect((await connection.status()).state).toBe("connected");

    const other = "999-other.apps.googleusercontent.com";
    expect((await failure(connection.saveClient({ client_id: other }))).code).toBe("setup_incomplete");
    expect((await connection.status()).state).toBe("connected");

    expect(await connection.saveClient({ client_id: other, client_secret: "other-secret" })).toMatchObject({
      state: "ready_to_connect", client_id: other, client_secret: { last_four: "cret" }
    });
    expect(google.revoked).toHaveLength(1);
    expect(await secrets.read("google.refresh_token")).toBeUndefined();
  });

  it("hands back the old account's access when a different account is connected", async () => {
    await connect();
    const old = await secrets.read("google.refresh_token");
    await connect();
    // The same account again: the earlier grant is left alone.
    expect(google.revoked).toEqual([]);
    const same = await secrets.read("google.refresh_token");
    google.accountEmail = "manager@example.test";
    await connect();
    expect(google.revoked).toEqual([same]);
    expect(old).not.toBe(same);
    expect((await connection.status()).email).toBe("manager@example.test");
  });

  it("does not bring a connection back when it ends while a refresh is under way", async () => {
    await connect();
    clock += 3600_000;
    const refreshing = failure(connection.accessToken());
    await connection.disconnect();
    expect((await refreshing).code).toBe("reconnect_needed");
    expect((await failure(connection.accessToken())).code).toBe("setup_incomplete");
  });

  it("forgets unfinished sign-ins beyond a small number", async () => {
    const first = await connection.begin({ redirect_uri: REDIRECT, binding: SESSION });
    for (let index = 0; index < 20; index += 1) await connection.begin({ redirect_uri: REDIRECT, binding: SESSION });
    const answer = await google.consent(first.url);
    expect((await failure(connection.complete({ ...answer, binding: SESSION }))).code).toBe("authorization_expired");
  });
});
