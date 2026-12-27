import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { sendAiRequest, type AiTransport } from "@loyalty-interchange/server";

export interface FakeAiRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface FakeAiReply {
  status?: number;
  headers?: Record<string, string>;
  /** Objects are sent as JSON; strings are sent as they are. */
  body?: unknown;
  /** Never answer, so the client's own timeout has to fire. */
  hang?: boolean;
  /** Send the headers and part of the body, then drop the connection. */
  cutOff?: boolean;
}

export interface FakeAi {
  url: string;
  requests: FakeAiRequest[];
  /** The parsed JSON body of every request that had one. */
  bodies(): Array<Record<string, unknown>>;
  close(): Promise<void>;
}

/** A provider look-alike on loopback, so the real clients run with no network. */
export function startFakeAi(reply: (request: FakeAiRequest, index: number) => FakeAiReply): Promise<FakeAi> {
  const requests: FakeAiRequest[] = [];
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      const seen = { method: request.method ?? "", path: request.url ?? "", headers: request.headers, body };
      requests.push(seen);
      const answer = reply(seen, requests.length - 1);
      if (answer.hang) return;
      const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? {});
      if (answer.cutOff) {
        response.writeHead(answer.status ?? 200, { "content-type": "application/json", "content-length": String(text.length + 50) });
        // Let the first half arrive before the line drops, so the client is mid-answer.
        response.write(text.slice(0, Math.max(1, Math.floor(text.length / 2))), () => setTimeout(() => response.destroy(), 20));
        return;
      }
      response.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
      response.end(text);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        bodies: () => requests.filter(({ body }) => body !== "").map(({ body }) => JSON.parse(body) as Record<string, unknown>),
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          })
      });
    });
  });
}

/**
 * Stands in for the public internet: DNS answers with a public address without asking
 * anyone, and the request addressed to `publicOrigin` is delivered to the loopback fake
 * by the library's own sender.
 */
export function hostedTransport(publicOrigin: string, fake: FakeAi): AiTransport {
  return {
    resolver: async () => ["8.8.8.8"],
    send: (request) => {
      if (request.url.origin !== publicOrigin) throw new Error(`unexpected destination ${request.url.origin}`);
      return sendAiRequest({ ...request, url: new URL(fake.url + request.url.pathname + request.url.search), addresses: ["127.0.0.1"] });
    }
  };
}

/** A transport that fails the test if anything tries to leave. */
export const noNetwork: Required<AiTransport> = {
  resolver: async () => {
    throw new Error("DNS must not be asked");
  },
  send: () => {
    throw new Error("nothing may be sent");
  }
};
