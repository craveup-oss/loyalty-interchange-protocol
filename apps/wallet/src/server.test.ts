import { connect } from "node:net";
import { describe, expect, it } from "vitest";
import { startWalletServer } from "./server.js";

describe("reference wallet BFF", () => {
  it("serves a public-safe synthetic wallet with hardened browser headers", async () => {
    const running = await startWalletServer({
      publicBaseUrl: "http://127.0.0.1:3230",
      cloudBaseUrl: "http://127.0.0.1:3220",
      tenantId: "demo-foodservice",
      providerId: "primary",
      demo: true
    });
    try {
      const page = await fetch(running.url);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(page.headers.get("permissions-policy")).toContain("payment=()");
      expect(await page.text()).toContain("Your rewards, ready when you are");
      expect(await (await fetch(`${running.url}/api/session`)).json()).toMatchObject({
        demo: true,
        data: {
          wallet: { points: 1700, tier: "VIP" },
          account: { customer: { customer_id: "demo-customer-001" } }
        }
      });
    } finally {
      await running.close();
    }
  });

  it("starts OIDC authorization with state, nonce, and PKCE while keeping secrets server-side", async () => {
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/.well-known/openid-configuration")) {
        return Response.json({
          issuer: "https://identity.example.test",
          authorization_endpoint: "https://identity.example.test/authorize",
          token_endpoint: "https://identity.example.test/token",
          jwks_uri: "https://identity.example.test/jwks"
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };
    const running = await startWalletServer({
      publicBaseUrl: "https://wallet.example.test",
      cloudBaseUrl: "https://customer-api.example.test",
      tenantId: "tenant-demo",
      providerId: "primary",
      oidcIssuer: "https://identity.example.test",
      oidcClientId: "wallet-client",
      oidcClientSecret: "server-only-example-secret",
      fetchImpl
    });
    try {
      const login = await fetch(`${running.url}/auth/login`, { redirect: "manual" });
      expect(login.status).toBe(302);
      const location = new URL(login.headers.get("location")!);
      expect(location.origin).toBe("https://identity.example.test");
      expect(location.searchParams.get("response_type")).toBe("code");
      expect(location.searchParams.get("code_challenge_method")).toBe("S256");
      expect(location.searchParams.get("code_challenge")).toBeTruthy();
      expect(location.searchParams.get("nonce")).toBeTruthy();
      expect(location.searchParams.get("state")).toBeTruthy();
      expect(location.search).not.toContain("server-only-example-secret");
      expect(login.headers.get("set-cookie")).toContain("HttpOnly");
      expect(login.headers.get("set-cookie")).toContain("Secure");
    } finally {
      await running.close();
    }
  });

  it("rejects customer APIs without a BFF session", async () => {
    const running = await startWalletServer({
      publicBaseUrl: "http://127.0.0.1:3230",
      cloudBaseUrl: "http://127.0.0.1:3220",
      tenantId: "tenant-demo",
      providerId: "primary",
      oidcIssuer: "https://identity.example.test",
      oidcClientId: "wallet-client"
    });
    try {
      const response = await fetch(`${running.url}/api/session`);
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ code: "unauthorized" });
    } finally {
      await running.close();
    }
  });

  it("requires a same-origin request for sign out", async () => {
    const running = await startWalletServer({
      publicBaseUrl: "http://127.0.0.1:3230",
      cloudBaseUrl: "http://127.0.0.1:3220",
      tenantId: "tenant-demo",
      providerId: "primary",
      demo: true
    });
    try {
      const response = await fetch(`${running.url}/auth/logout`, {
        method: "POST",
        headers: { origin: "https://attacker.example.test" }
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "origin_mismatch" });
    } finally {
      await running.close();
    }
  });

  it("answers 400 when the request target cannot be read", async () => {
    const running = await startWalletServer({
      publicBaseUrl: "http://127.0.0.1:3230",
      cloudBaseUrl: "http://127.0.0.1:3220",
      tenantId: "demo-foodservice",
      providerId: "primary",
      demo: true
    });
    const { hostname, port } = new URL(running.url);
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        let received = "";
        const socket = connect(Number(port), hostname, () =>
          socket.write("GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        );
        socket.setTimeout(3_000, () => socket.destroy(new Error("No answer")));
        socket.on("data", (chunk) => { received += chunk.toString(); });
        socket.on("end", () => resolve(received));
        socket.on("error", reject);
      });
      expect(answer).toMatch(/^HTTP\/1\.1 400 /);
      expect(answer).toContain("\"code\":\"invalid_request_target\"");
    } finally {
      await running.close();
    }
  });

  it("keeps accepting OIDC logins under heavy volume with stateless sealed state cookies", async () => {
    const running = await startWalletServer({
      publicBaseUrl: "http://127.0.0.1:3230",
      cloudBaseUrl: "http://127.0.0.1:3220",
      tenantId: "demo-foodservice",
      providerId: "primary",
      oidcIssuer: "https://issuer.example.test",
      oidcClientId: "wallet-client",
      oidcClientSecret: "wallet-secret",
      fetchImpl: async () => new Response(JSON.stringify({
        issuer: "https://issuer.example.test",
        authorization_endpoint: "https://issuer.example.test/authorize",
        token_endpoint: "https://issuer.example.test/token",
        jwks_uri: "https://issuer.example.test/jwks"
      }), { status: 200, headers: { "content-type": "application/json" } })
    });
    try {
      for (let i = 0; i < 1_050; i += 1) {
        const res = await fetch(`${running.url}/auth/login`, { redirect: "manual" });
        expect(res.status).toBe(302);
        if (i === 1_049) {
          const cookieHeader = res.headers.get("set-cookie") ?? "";
          expect(cookieHeader).toContain("lip_wallet_oauth_state=");
          expect(cookieHeader).toContain("HttpOnly");
          const location = new URL(res.headers.get("location")!);
          const state = location.searchParams.get("state")!;
          // Tampered cookie is rejected with 400 and cleared
          const bad = await fetch(`${running.url}/auth/callback?state=${encodeURIComponent(state)}&code=abc`, {
            headers: { cookie: `${cookieHeader.split(";")[0]}tampered` }
          });
          expect(bad.status).toBe(400);
          expect(await bad.json()).toMatchObject({ code: "invalid_oauth_state" });
          expect(bad.headers.get("set-cookie")).toContain("Max-Age=0");
        }
      }
    } finally {
      await running.close();
    }
  });

  it("treats a malformed cookie value as missing instead of throwing 500", async () => {
    const running = await startWalletServer({
      publicBaseUrl: "http://127.0.0.1:3230",
      cloudBaseUrl: "http://127.0.0.1:3220",
      tenantId: "demo-foodservice",
      providerId: "primary",
      demo: true
    });
    try {
      const res = await fetch(`${running.url}/auth/callback?state=abc&code=def`, {
        headers: { cookie: "lip_wallet_oauth_state=%E0%A4%A" }
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "invalid_oauth_state" });
    } finally {
      await running.close();
    }
  });
});
