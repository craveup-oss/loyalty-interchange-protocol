import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoyaltyEvent } from "@loyalty-interchange/protocol";
import { WebhookDispatcher, WebhookMessagingAdapter, type ConnectorDelivery } from "@loyalty-interchange/server";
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

async function receiver(status = 200) {
  const received: Array<{ url: string; host: string; body: string; message: string }> = [];
  const server = createServer(authority.serverFor("receiver.example"), (request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    request.on("end", () => {
      received.push({ url: request.url!, host: request.headers.host!, body, message: String(request.headers["x-lip-message-id"] ?? "") });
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
    expect(received).toEqual([{ url: "/in?a=1", host: `receiver.example:${port}`, body: JSON.stringify(delivery), message: "message-1" }]);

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
});
