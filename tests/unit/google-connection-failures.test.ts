import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleConnection, GoogleConnectorError, type GoogleConnectionStatus } from "@loyalty-interchange/server";
import { FakeGoogle, MemorySecretStore, MemorySettingsStore } from "./google-fakes.js";

const REDIRECT = "http://127.0.0.1:8080/admin/api/v1/connect/google/callback";
const BY_HAND = /end it yourself.*Google Account/;

describe("when a Google connection cannot be saved or ended cleanly", () => {
  let google: FakeGoogle;
  let secrets: MemorySecretStore;
  let settings: MemorySettingsStore;
  let connection: GoogleConnection;
  let revokeDown: boolean;

  const connect = async (email = "owner@example.test"): Promise<GoogleConnectionStatus & { notice?: string }> => {
    google.accountEmail = email;
    const { url } = await connection.begin({ redirect_uri: REDIRECT, binding: "session" });
    return connection.complete({ ...(await google.consent(url)), binding: "session" });
  };
  const failure = async (action: Promise<unknown>): Promise<GoogleConnectorError> => {
    const error = await action.then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(GoogleConnectorError);
    expect((error as Error).message).not.toMatch(/disk full/);
    return error as GoogleConnectorError;
  };
  const token = () => secrets.read("google.refresh_token");

  beforeEach(async () => {
    google = new FakeGoogle();
    google.redirectUris = [REDIRECT];
    const endpoints = await google.start();
    secrets = new MemorySecretStore();
    settings = new MemorySettingsStore();
    revokeDown = false;
    connection = new GoogleConnection({
      secrets, settings, endpoints,
      fetch: (input, init) => revokeDown && String(input).endsWith("/revoke") ? Promise.reject(new TypeError("fetch failed")) : fetch(input, init)
    });
    await connection.saveClient({ client_id: google.clientId, client_secret: google.clientSecret });
    await connect();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await google.stop();
  });

  const steps = [
    ["the account", () => vi.spyOn(settings, "update").mockRejectedValueOnce(new Error("disk full"))],
    ["the new access", () => vi.spyOn(secrets, "write").mockRejectedValueOnce(new Error("disk full"))]
  ] as const;

  for (const [what, breakIt] of steps) {
    it(`keeps no access at all when ${what} cannot be saved for a different account`, async () => {
      await token();
      const { url } = await connection.begin({ redirect_uri: REDIRECT, binding: "session" });
      const answer = await google.consent(url);
      google.accountEmail = "manager@example.test";
      breakIt();
      const error = await failure(connection.complete({ ...answer, binding: "session" }));
      expect(error.code).toBe("not_saved");
      expect(error.message).toMatch(/Connect again/);
      expect(await token()).toBeUndefined();
      expect((await connection.status()).state).toBe("reconnect_needed");
      expect((await failure(connection.accessToken())).code).toBe("reconnect_needed");
      // Neither account's access is left working at Google.
      expect(google.liveRefreshTokens()).toEqual([]);

      await connect("manager@example.test");
      expect(await connection.status()).toMatchObject({ state: "connected", email: "manager@example.test" });
    });
  }

  it("never pairs one account's access with another's address, even if the server stops between two writes", async () => {
    const pairs: Array<[string | undefined, string | undefined]> = [];
    const owners = new Map([[await token(), "owner@example.test"]]);
    const record = async (): Promise<void> => {
      const stored = secrets.values.get("google.refresh_token");
      pairs.push([stored ? owners.get(stored) ?? "manager@example.test" : undefined, settings.current.connection?.email]);
    };
    for (const [store, method] of [[secrets, "write"], [secrets, "remove"], [settings, "update"]] as const) {
      const original = (store as never as Record<string, (...args: unknown[]) => Promise<unknown>>)[method]!.bind(store);
      vi.spyOn(store as never as Record<string, (...args: unknown[]) => Promise<unknown>>, method).mockImplementation(async (...args) => {
        const result = await original(...args);
        await record();
        return result;
      });
    }
    await connect("manager@example.test");
    expect(pairs.length).toBeGreaterThan(1);
    for (const [holder, shown] of pairs) if (holder) expect(holder).toBe(shown);
  });

  it("still asks Google to end the access when a disconnect cannot be saved, and finishes on the next try", async () => {
    const stored = await token();
    vi.spyOn(settings, "update").mockRejectedValueOnce(new Error("disk full"));
    const error = await failure(connection.disconnect());
    expect(error.code).toBe("not_saved");
    expect(error.message).toMatch(/Disconnect again/);
    expect(google.revoked).toEqual([stored]);
    expect((await failure(connection.accessToken())).code).toBe("reconnect_needed");
    expect(await connection.disconnect()).toEqual({ revoked: false });
    expect((await connection.status()).state).toBe("ready_to_connect");
  });

  it("forgets the account when only the access could not be removed, so nothing can use what is left", async () => {
    vi.spyOn(secrets, "remove").mockRejectedValueOnce(new Error("disk full"));
    expect((await failure(connection.disconnect())).code).toBe("not_saved");
    expect(settings.current.connection).toBeUndefined();
    expect(google.liveRefreshTokens()).toEqual([]);
    expect((await failure(connection.accessToken())).code).toBe("setup_incomplete");
  });

  it("changes nothing when the stored access cannot be read for a disconnect", async () => {
    vi.spyOn(secrets, "read").mockRejectedValueOnce(new Error("disk full"));
    const error = await failure(connection.disconnect());
    expect(error.message).toMatch(/still connected/);
    expect((await connection.status()).state).toBe("connected");
    expect(google.requests.revoke).toBe(0);
  });

  it("says in plain words when Google could not be told, wherever that happens", async () => {
    revokeDown = true;
    const switched = await connect("manager@example.test");
    expect(switched).toMatchObject({ state: "connected", email: "manager@example.test", notice: expect.stringMatching(BY_HAND) });

    google.grantedScopes = ["openid", "email"];
    expect((await failure(connect("manager@example.test"))).message).toMatch(BY_HAND);
    google.grantedScopes = undefined;

    vi.spyOn(settings, "update").mockRejectedValueOnce(new Error("disk full"));
    expect((await failure(connect("owner@example.test"))).message).toMatch(BY_HAND);

    await connect("owner@example.test");
    expect(await connection.saveClient({ client_id: "999-other.apps.googleusercontent.com", client_secret: "other-secret" }))
      .toMatchObject({ state: "ready_to_connect", notice: expect.stringMatching(BY_HAND) });
    expect(await connection.disconnect()).toEqual({ revoked: false });
  });

  it("does not ask the owner to do anything when Google says the access had already ended", async () => {
    google.endRefreshTokens();
    expect(await connection.disconnect()).toEqual({ revoked: true });
  });
});
