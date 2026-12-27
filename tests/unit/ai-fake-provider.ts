import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Type } from "@sinclair/typebox";
import { afterEach, expect } from "vitest";
import { AiError } from "../../packages/server/src/ai/errors.js";
import { sendAiRequest } from "../../packages/server/src/ai/http.js";
import { type AiTransport } from "../../packages/server/src/ai/types.js";
import { type AiUsageCap, type AiUsageEntry, type AiUsageOutcome, type AiUsageRequest, type AiUsageSink } from "../../packages/server/src/ai/usage.js";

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
export const noNetwork: Required<Pick<AiTransport, "resolver" | "send">> = {
  resolver: async () => {
    throw new Error("DNS must not be asked");
  },
  send: () => {
    throw new Error("nothing may be sent");
  }
};

export const KEY = "test-key-for-fake-server";
/** Planted in provider answers; no error or record may ever carry it. */
export const MARKER = "RAW-PROVIDER-TEXT-MUST-NOT-LEAK";
export const ask = { system: "You are terse.", prompt: "Say hello." };
export const shape = { name: "greeting", schema: Type.Object({ greeting: Type.String() }, { additionalProperties: false }) };
export const shapeAsJson = { type: "object", properties: { greeting: { type: "string" } }, required: ["greeting"], additionalProperties: false };

/** Starts fakes that are closed again after each test. */
export function useFakes(): (reply: (request: FakeAiRequest, index: number) => FakeAiReply) => Promise<FakeAi> {
  const open: FakeAi[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((server) => server.close()));
  });
  return async (reply) => {
    const server = await startFakeAi(reply);
    open.push(server);
    return server;
  };
}

export const anthropicAnswer = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "msg_fake",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-6",
  content: [
    { type: "thinking", thinking: "" },
    { type: "text", text: "first block" },
    { type: "text", text: "Hello there." }
  ],
  stop_reason: "end_turn",
  usage: { input_tokens: 21, output_tokens: 7 },
  ...overrides
});

export const chatAnswer = (overrides: Record<string, unknown> = {}, message: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "chatcmpl-fake",
  object: "chat.completion",
  model: "house-model-1",
  choices: [{ index: 0, message: { role: "assistant", content: "Hello there.", ...message }, finish_reason: "stop" }],
  usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
  ...overrides
});

/** The failure kind, after checking that nothing the provider said travelled with it. */
export async function kindOf(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error as object))).not.toContain(MARKER);
    expect((error as Error).cause).toBeUndefined();
    return error instanceof AiError ? error.kind : `other: ${String(error)}`;
  }
  return "no error";
}

/**
 * The usage store phase 2 will back with storage. `reserve` counts and adds in one step with
 * nothing awaited in between, which is what makes the monthly limit hold.
 */
export class RememberingUsage implements AiUsageSink {
  private readonly held = new Map<string, AiUsageRequest>();
  public readonly entries: AiUsageEntry[] = [];
  public constructor(private readonly already = 0) {}
  public async reserve(request: AiUsageRequest, cap?: AiUsageCap): Promise<string | undefined> {
    const counted = this.already + [...this.held.values(), ...this.entries].filter(({ at }) => cap !== undefined && at >= cap.since).length;
    if (cap !== undefined && counted >= cap.limit) return undefined;
    const id = `r${this.held.size + this.entries.length + 1}-${Math.random()}`;
    this.held.set(id, request);
    return id;
  }
  public async settle(reservation: string, outcome: AiUsageOutcome | "not_sent"): Promise<void> {
    const request = this.held.get(reservation);
    this.held.delete(reservation);
    if (request !== undefined && outcome !== "not_sent") this.entries.push({ ...request, ...outcome });
  }
  /** Requests reserved and not settled yet. */
  public get open(): number {
    return this.held.size;
  }
}
