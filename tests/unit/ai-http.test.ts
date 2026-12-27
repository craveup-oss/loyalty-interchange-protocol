import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { connect } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { AiError } from "../../packages/server/src/ai/errors.js";
import { sendAiRequest } from "../../packages/server/src/ai/http.js";
import { createAiProvider } from "../../packages/server/src/ai/provider.js";
import { MARKER, ask, chatAnswer, kindOf, useFakes } from "./ai-fake-provider.js";
import { createTestAuthority } from "./ai-test-certificates.js";

const fake = useFakes();

const wire = (url: string, addresses: string[], ca?: string[]): Parameters<typeof sendAiRequest>[0] => ({
  url: new URL(url),
  addresses,
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}",
  signal: AbortSignal.timeout(4000),
  ...(ca ? { ca } : {})
});

describe("request sender", () => {
  it("dials the given address and never looks the name up itself", async () => {
    const server = await fake(() => ({ body: { ok: true } }));
    const port = new URL(server.url).port;
    const response = await sendAiRequest(wire(`http://never-looked-up.example.test:${port}/v1/x?y=1`, ["127.0.0.1"]));
    expect(response).toEqual({ status: 200, text: '{"ok":true}' });
    expect(server.requests[0]).toMatchObject({ method: "POST", path: "/v1/x?y=1", body: "{}" });
    expect(server.requests[0]?.headers.host).toBe(`never-looked-up.example.test:${port}`);
  });

  it("has nowhere to go without a checked address", async () => {
    const server = await fake(() => ({ body: {} }));
    const port = new URL(server.url).port;
    await expect(sendAiRequest(wire(`http://never-looked-up.example.test:${port}/`, []))).rejects.toThrow();
    await expect(sendAiRequest(wire(`${server.url}/`, ["10.0.0.5"]))).rejects.toThrow();
    expect(server.requests).toHaveLength(0);
  });

  it("does not read the body of a failed answer", async () => {
    const server = await fake(() => ({ status: 500, body: MARKER }));
    expect(await sendAiRequest(wire(`${server.url}/`, ["127.0.0.1"]))).toEqual({ status: 500, text: "" });
  });
});

describe("certificate checks on a pinned connection", () => {
  const authority = createTestAuthority();
  const servers: Server[] = [];
  let seen = 0;

  /** An HTTPS server on loopback whose certificate is for the given name. */
  async function httpsServerFor(certificateName: string): Promise<number> {
    const server = createServer(authority.serverFor(certificateName), (_request, response) => {
      seen += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(chatAnswer()));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  afterEach(async () => {
    seen = 0;
    delete process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          })
      )
    );
  });

  const refusal = async (run: Promise<unknown>): Promise<string> => {
    try {
      await run;
    } catch (error) {
      return error instanceof AiError ? error.kind : `other: ${String(error)}`;
    }
    return "no error";
  };

  it("accepts a certificate for the name in the address, even though it dials the checked IP address", async () => {
    const port = await httpsServerFor("ai.example.test");
    const response = await sendAiRequest(wire(`https://ai.example.test:${port}/v1/chat/completions`, ["127.0.0.1"], [authority.certificate]));
    expect(response.status).toBe(200);
    expect(seen).toBe(1);
  });

  it("refuses a trusted certificate that is for another name, before anything is sent", async () => {
    const port = await httpsServerFor("other.example.test");
    expect(await refusal(sendAiRequest(wire(`https://ai.example.test:${port}/v1/chat/completions`, ["127.0.0.1"], [authority.certificate])))).toBe("not_trusted");
    expect(seen).toBe(0);
    // The same connection made by hand fails on the name and on nothing else.
    const code = await new Promise<unknown>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port, servername: "ai.example.test", ca: [authority.certificate] });
      socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code));
      socket.once("secureConnect", () => resolve("connected"));
    });
    expect(code).toBe("ERR_TLS_CERT_ALTNAME_INVALID");
  });

  it("does not accept a name certificate for the bare IP address it dials", async () => {
    const port = await httpsServerFor("ai.example.test");
    expect(await refusal(sendAiRequest(wire(`https://127.0.0.1:${port}/v1/chat/completions`, ["127.0.0.1"], [authority.certificate])))).toBe("not_trusted");
    expect(seen).toBe(0);
  });

  it("refuses a certificate from an authority it was not told to trust", async () => {
    const port = await httpsServerFor("ai.example.test");
    expect(await refusal(sendAiRequest(wire(`https://ai.example.test:${port}/v1/chat/completions`, ["127.0.0.1"])))).toBe("not_trusted");
    expect(await refusal(sendAiRequest(wire(`https://ai.example.test:${port}/v1/chat/completions`, ["127.0.0.1"], [createTestAuthority().certificate])))).toBe("not_trusted");
    expect(seen).toBe(0);
  });

  it("keeps checking even when the whole process was told not to", async () => {
    const port = await httpsServerFor("other.example.test");
    process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0";
    expect(await refusal(sendAiRequest(wire(`https://ai.example.test:${port}/v1/chat/completions`, ["127.0.0.1"], [authority.certificate])))).toBe("not_trusted");
    expect(await refusal(sendAiRequest(wire(`https://ai.example.test:${port}/v1/chat/completions`, ["127.0.0.1"])))).toBe("not_trusted");
    expect(seen).toBe(0);
  });

  it("tells the owner in plain words when a provider's certificate cannot be checked", async () => {
    const good = await httpsServerFor("ai.example.test");
    const wrong = await httpsServerFor("other.example.test");
    const provider = (port: number) =>
      createAiProvider(
        { provider: "openai-compatible", address: `https://ai.example.test:${port}/v1`, model: "house-model-1" },
        { allowPrivateNetworks: true, transport: { resolver: async () => ["127.0.0.1"], ca: [authority.certificate] } }
      );
    expect((await provider(good).generate(ask)).text).toBe("Hello there.");
    await expect(provider(wrong).generate(ask)).rejects.toMatchObject({
      kind: "not_trusted",
      message: "The AI service's security certificate could not be checked, so nothing was sent. Check the address in Settings."
    });
    expect(await kindOf(provider(wrong).listModels())).toBe("not_trusted");
    expect(seen).toBe(1);
  });
});
