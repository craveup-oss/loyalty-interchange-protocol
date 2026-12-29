import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoyaltyEvent } from "@loyalty-interchange/protocol";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import {
  CampaignService,
  EngagementService,
  WebhookDispatcher,
  WebhookMessagingAdapter,
  type CampaignState,
  type ConnectorDelivery,
  type EngagementState
} from "@loyalty-interchange/server";
import { AsyncSqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import { checkedSender } from "../../packages/server/src/outbound-request.js";
import { makeEnroll, makeProgram } from "../fixtures.js";
import { createTestAuthority } from "./ai-test-certificates.js";

const dialled = vi.hoisted(() => ({ names: [] as string[], addresses: [] as unknown[], ca: "" }));

// Records the address a request is pinned to, then sends it to the test server instead.
vi.mock("node:https", async (original) => {
  const https = await original<typeof import("node:https")>();
  return {
    ...https,
    request: (options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      dialled.names.push(String(options.host));
      options.lookup?.(String(options.host), { all: true }, (_error, addresses) => dialled.addresses.push(addresses));
      return https.request({
        ...options, ca: dialled.ca,
        lookup: (_name, _options, answer) => (answer as (error: null, all: object[]) => void)(null, [{ address: "127.0.0.1", family: 4 }])
      }, callback);
    }
  };
});

const { createServer } = await vi.importActual<typeof import("node:https")>("node:https");
const authority = createTestAuthority();
dialled.ca = authority.certificate;

const closers: Array<() => void> = [];
afterEach(() => {
  dialled.names = [];
  dialled.addresses = [];
  for (const close of closers.splice(0)) close();
});

const switching = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n";

async function receiver(...statuses: Array<number | "silent">) {
  const received: Array<{ url: string; host: string; body: string; message: string; agent: string | undefined; accept: string | undefined }> = [];
  const server = createServer(authority.serverFor("receiver.example"), (request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    request.on("end", () => {
      received.push({ url: request.url!, host: request.headers.host!, body, message: String(request.headers["x-lip-message-id"] ?? ""),
        agent: request.headers["user-agent"], accept: request.headers.accept });
      const status = statuses[received.length - 1] ?? 200;
      if (status === "silent") return;
      if (status === 101) { request.socket.write(switching); return; }
      response.writeHead(status, status === 307 ? { location: "https://receiver.example/elsewhere" } : {});
      response.end();
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as AddressInfo).port;
  return { received, port, url: `https://receiver.example:${port}/in?a=1` };
}

const delivery = { message_id: "message-1", template_id: "hello", content: {} } as unknown as ConnectorDelivery;
const pinned = [[{ address: "8.8.8.8", family: 4 }]];

describe("deliveries to a named receiver", () => {
  it("connects a messaging connector only to the address that was checked, and still verifies the name", async () => {
    const { received, port, url } = await receiver();
    let lookups = 0;
    const adapter = new WebhookMessagingAdapter(undefined, { resolver: async () => { lookups += 1; return ["8.8.8.8"]; } });
    await adapter.deliver({ configuration: { url }, secret: "sixteen-byte-secret", delivery });
    expect(lookups).toBe(1);
    expect(dialled).toMatchObject({ names: ["receiver.example"], addresses: pinned });
    expect(received).toMatchObject([{ url: "/in?a=1", host: `receiver.example:${port}`, body: JSON.stringify(delivery), message: "message-1" }]);

    await expect(adapter.deliver({
      configuration: { url: url.replace("receiver.example", "other.example") }, secret: "sixteen-byte-secret", delivery
    })).rejects.toThrow();
    expect(received).toHaveLength(1);
  });

  it("reports a redirect as a failed delivery", async () => {
    const { received, url } = await receiver(307);
    const adapter = new WebhookMessagingAdapter(undefined, { resolver: async () => ["8.8.8.8"] });
    await expect(adapter.deliver({ configuration: { url }, secret: "sixteen-byte-secret", delivery })).rejects.toThrow(/HTTP 307/);
    expect(received).toHaveLength(1);
  });

  it("connects a webhook subscription only to the address that was checked", async () => {
    const { received, url } = await receiver();
    const dispatcher = await WebhookDispatcher.create({
      subscriptions: [{ url, secret: "sixteen-byte-secret" }], maxAttempts: 1, resolve: async () => ["8.8.8.8"]
    });
    const event = { specversion: "1.0", id: "event-1", source: "urn:test", type: "org.loyalty-interchange.member.enrolled.v1" } as unknown as LoyaltyEvent;
    dispatcher.emit(event);
    await dispatcher.flush();
    expect(dispatcher.deliveries()).toEqual([expect.objectContaining({ status: "delivered" })]);
    expect(dialled).toMatchObject({ names: ["receiver.example"], addresses: pinned });
    expect(received[0]!.body).toBe(JSON.stringify(event));
  });

  it("fails a delivery the receiver answers by switching protocols, and goes on to the next guest", async () => {
    const { received, url } = await receiver(101, 200);
    const engine = new LoyaltyEngine(makeProgram());
    for (const id of ["first", "second"]) {
      engine.enroll({ ...makeEnroll(`switching-${id}`), member_id: id, identity: { type: "token", value: id } });
    }
    const campaigns = await CampaignService.create({
      store: new AsyncSqliteStateStore<CampaignState>({ path: ":memory:", key: "campaigns" }), engine, persistEngine: () => undefined
    });
    const engagement = await EngagementService.create({
      store: new AsyncSqliteStateStore<EngagementState>({ path: ":memory:", key: "engagement" }), engine, campaigns, schedulerIntervalMs: false,
      adapters: [new WebhookMessagingAdapter(undefined, { resolver: async () => ["8.8.8.8"] })]
    });
    try {
      await campaigns.upsertSegment({ segment_id: "both", name: "Both", member_ids: ["first", "second"] });
      await engagement.upsertConnector({ connector_id: "crm", name: "CRM", type: "webhook", configuration: { url }, secret: "sixteen-byte-secret" });
      await engagement.enqueue({
        idempotency_key: "once", connector_id: "crm", segment_id: "both", template_id: "hello", content: {}, purpose: "transactional"
      });
      expect(await engagement.runDueJobs()).toBe(1);
      expect(received).toHaveLength(2);
      expect(engagement.snapshot().jobs[0]!.deliveries).toEqual([
        expect.objectContaining({ member_id: "first", status: "failed", attempts: 1, error: "The receiver closed the connection without a response" }),
        expect.objectContaining({ member_id: "second", status: "delivered" })
      ]);
    } finally {
      await engagement.close();
      await campaigns.close();
    }
  });

  it("gives up at the timeout when the receiver never answers", async () => {
    const { received, url } = await receiver("silent");
    const send = await checkedSender(url, AbortSignal.timeout(300), { resolver: async () => ["8.8.8.8"] });
    await expect(send({ headers: {}, body: "{}" })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(received).toHaveLength(1);
  });

  it("counts the name lookup in a webhook's timeout", async () => {
    const dispatcher = await WebhookDispatcher.create({
      subscriptions: [{ url: "https://receiver.example/in", secret: "sixteen-byte-secret" }], maxAttempts: 1, timeoutMs: 50,
      resolve: () => new Promise(() => undefined)
    });
    dispatcher.emit({ specversion: "1.0", id: "event-1", source: "urn:test", type: "org.loyalty-interchange.member.enrolled.v1" } as unknown as LoyaltyEvent);
    await dispatcher.flush();
    expect(dispatcher.deliveries()).toEqual([expect.objectContaining({ status: "failed", last_error: expect.stringMatching(/timeout/) })]);
  });

  it("says who is calling, unless the caller says otherwise", async () => {
    const { received, url } = await receiver();
    const send = await checkedSender(url, AbortSignal.timeout(2_000), { resolver: async () => ["8.8.8.8"] });
    await send({ headers: {}, body: "{}" });
    await send({ headers: { "User-Agent": "Another", Accept: "text/plain" }, body: "{}" });
    expect(received.map(({ agent, accept }) => [agent, accept])).toEqual([["OpenRegulars", "*/*"], ["Another", "text/plain"]]);
  });

  it("uses plain HTTP for a named local receiver when private networks are allowed", async () => {
    const received: string[] = [];
    const server = createHttpServer((request, response) => {
      received.push(request.headers.host!);
      response.end();
    }).listen(0, "localhost");
    await once(server, "listening");
    closers.push(() => { server.closeAllConnections(); server.close(); });
    const host = `localhost:${(server.address() as AddressInfo).port}`;
    const send = await checkedSender(`http://${host}/in`, AbortSignal.timeout(2_000), { allowPrivateNetworks: true });
    expect(await send({ headers: {}, body: "{}" })).toMatchObject({ ok: true });
    expect(received).toEqual([host]);
    expect(dialled.names).toEqual([]);
  });
});
