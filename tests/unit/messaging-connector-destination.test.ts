import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AsyncSqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import {
  DeliveryStopped,
  WebhookMessagingAdapter,
  createDemoPlatform,
  startReferenceServer,
  type ConnectorDelivery,
  type DemoPlatform,
  type EngagementState
} from "@loyalty-interchange/server";

const secret = "sixteen-byte-secret";
const delivery: ConnectorDelivery = {
  message_id: "message-1",
  member: {
    member_id: "guest-1", program_id: "demo-foodservice", status: "active", joined_at: "2026-07-14T10:00:00.000Z",
    identities: [{ type: "loyalty_id", value: "guest-1" }]
  },
  template_id: "hello", content: {}, purpose: "transactional", occurred_at: "2026-07-14T10:00:00.000Z"
};

let directory: string;
let databasePath: string;
let receiver: Server;
let receiverUrl: string;
let received: string[];
let redirectTo: string | undefined;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "lip-connector-destination-"));
  databasePath = join(directory, "reference.db");
  received = [];
  redirectTo = undefined;
  receiver = createServer((request, response) => {
    received.push(request.url!);
    if (redirectTo && request.url === "/start") response.writeHead(307, { location: redirectTo });
    response.end();
  }).listen(0, "127.0.0.1");
  await once(receiver, "listening");
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
});

afterEach(() => {
  vi.restoreAllMocks();
  receiver.close();
  rmSync(directory, { recursive: true, force: true });
});

const open = (allowPrivateWebhookNetworks = false): Promise<DemoPlatform> =>
  createDemoPlatform({ databasePath, seed: false, webhooks: [], ...(allowPrivateWebhookNetworks ? { allowPrivateWebhookNetworks } : {}) });

const connector = (url: string, withSecret = true) => ({
  connector_id: "crm", name: "CRM", type: "webhook", configuration: { url }, ...(withSecret ? { secret } : {})
});

async function queue(platform: DemoPlatform) {
  await platform.customerData.upsertProfile({ member_id: "guest-1" });
  await platform.campaigns.upsertSegment({ segment_id: "solo", name: "One guest", member_ids: ["guest-1"] });
  return platform.engagement.enqueue({
    idempotency_key: "once", connector_id: "crm", segment_id: "solo", template_id: "hello", content: {}, purpose: "transactional"
  });
}

describe("messaging connector destinations", () => {
  it.each([
    "http://receiver.example/in",
    "https://127.0.0.1/in",
    "https://169.254.169.254/latest",
    "https://service.internal/in",
    "https://user:password@receiver.example/in",
    "not a url"
  ])("refuses to save %s with a 422 on both routes", async (url) => {
    const platform = await open();
    const running = await startReferenceServer(platform.engine, {
      apiKey: "connector-key",
      admin: {
        campaigns: platform.campaigns, customerData: platform.customerData, engagement: platform.engagement,
        access: platform.access, webhookManager: platform.webhooks
      }
    });
    try {
      for (const path of ["/platform/v1/connectors", "/admin/api/v1/engagement/connectors"]) {
        const response = await fetch(`${running.url}${path}`, {
          method: "PUT",
          headers: { authorization: "Bearer connector-key", "content-type": "application/json" },
          body: JSON.stringify(connector(url))
        });
        expect(response.status, path).toBe(422);
        expect(await response.json()).toMatchObject({ code: "validation_failed", detail: expect.stringMatching(/^Connector URL/) });
      }
      expect(platform.engagement.snapshot().connectors).toEqual([]);
    } finally {
      await running.close();
      await platform.close();
    }
  });

  it("reaches a local receiver only with the existing development switch", async () => {
    const platform = await open(true);
    try {
      await platform.engagement.upsertConnector(connector(`${receiverUrl}/in`));
      const job = await queue(platform);
      expect((await platform.engagement.runJob(job.job_id)).status).toBe("completed");
      expect(received).toEqual(["/in"]);
    } finally {
      await platform.close();
    }
  });

  it("fails a saved connector that is now refused with a clear message, and keeps running jobs", async () => {
    const before = await open(true);
    await before.engagement.upsertConnector(connector(`${receiverUrl}/in`));
    await queue(before);
    await before.close();

    const after = await open();
    try {
      await expect(after.engagement.runDueJobs()).resolves.toBe(1);
      expect(after.engagement.snapshot().jobs[0]!.deliveries).toEqual([
        expect.objectContaining({ status: "failed", attempts: 1, error: expect.stringMatching(/^Connector URL is not allowed: .*HTTPS/) })
      ]);
      expect(received).toEqual([]);
    } finally {
      await after.close();
    }
  });

  it("lets a refused connector be switched off as it is, but not back on", async () => {
    const before = await open(true);
    await before.engagement.upsertConnector(connector(`${receiverUrl}/in`));
    await before.close();

    const { engagement, close } = await open();
    try {
      const refused = { code: "validation_failed", status: 422, message: expect.stringMatching(/^Connector URL is not allowed/) };
      const saved = connector(`${receiverUrl}/in`, false);
      await expect(engagement.upsertConnector({ ...saved, name: "Still on" })).rejects.toMatchObject(refused);
      await expect(engagement.upsertConnector({ ...connector(`${receiverUrl}/other`), active: false })).rejects.toMatchObject(refused);
      await expect(engagement.upsertConnector({ ...connector(`${receiverUrl}/in`), connector_id: "new", active: false })).rejects.toMatchObject(refused);
      expect(await engagement.upsertConnector({ ...saved, active: false })).toMatchObject({ active: false });
      expect(engagement.snapshot().connectors).toEqual([expect.objectContaining({ active: false, secret_configured: true })]);
      await expect(engagement.upsertConnector({ ...saved, active: true })).rejects.toMatchObject(refused);
    } finally {
      await close();
    }
  });

  it("leaves the jobs of a switched-off connector waiting and runs the others", async () => {
    const platform = await open(true);
    const { engagement } = platform;
    try {
      const url = `${receiverUrl}/in`;
      await engagement.upsertConnector(connector(url));
      await queue(platform);
      await engagement.upsertConnector({ ...connector(`${receiverUrl}/off`), connector_id: "off" });
      const facts = { connector_id: "off", segment_id: "solo", template_id: "hello", content: {}, purpose: "transactional" as const };
      // The newest job runs first, so this one is ahead of the healthy one.
      const waiting = await engagement.enqueue({ ...facts, idempotency_key: "off" });
      await engagement.upsertConnector({ ...connector(`${receiverUrl}/off`), connector_id: "off", active: false });

      expect(await engagement.runDueJobs()).toBe(1);
      expect(received).toEqual(["/in"]);
      expect(engagement.snapshot().jobs.find(({ job_id }) => job_id === waiting.job_id)).toEqual(waiting);

      await engagement.upsertConnector({ ...connector(`${receiverUrl}/off`), connector_id: "off", active: true });
      expect(await engagement.runDueJobs()).toBe(1);
      expect(received).toEqual(["/in", "/off"]);
    } finally {
      await platform.close();
    }
  });

  it("does not follow a redirect", async () => {
    redirectTo = `${receiverUrl}/elsewhere`;
    const adapter = new WebhookMessagingAdapter(undefined, { allowPrivateNetworks: true });
    await expect(adapter.deliver({ configuration: { url: `${receiverUrl}/start` }, secret, delivery })).rejects.toThrow();
    expect(received).toEqual(["/start"]);
  });

  it("checks what the name resolves to when it delivers", async () => {
    let sent = 0;
    const adapter = new WebhookMessagingAdapter(async () => { sent += 1; return new Response(); }, {
      resolver: async () => ["8.8.8.8", "10.0.0.5"]
    });
    await expect(adapter.deliver({ configuration: { url: "https://receiver.example/in" }, secret, delivery }))
      .rejects.toThrow(/private, reserved/);
    expect(sent).toBe(0);
  });

  it("gives up when the name lookup never answers", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(20));
    const adapter = new WebhookMessagingAdapter(undefined, { resolver: () => new Promise(() => undefined) });
    await expect(adapter.deliver({ configuration: { url: "https://receiver.example/in" }, secret, delivery }))
      .rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("asks again whether the guest may be messaged after the name was looked up", async () => {
    let sent = 0;
    const order: string[] = [];
    const adapter = new WebhookMessagingAdapter(async () => { sent += 1; return new Response(); }, {
      resolver: async () => { order.push("lookup"); return ["8.8.8.8"]; }
    });
    await expect(adapter.deliver({
      configuration: { url: "https://receiver.example/in" }, secret, delivery,
      recheck: () => { order.push("recheck"); throw new DeliveryStopped("marketing_consent_required"); }
    })).rejects.toBeInstanceOf(DeliveryStopped);
    expect(order).toEqual(["lookup", "recheck"]);
    expect(sent).toBe(0);
  });
});

describe("changing where a messaging connector sends", () => {
  it("needs the secret again when the URL changes, and only then", async () => {
    const platform = await open();
    const { engagement } = platform;
    try {
      await engagement.upsertConnector(connector("https://receiver.example/in"));
      await expect(engagement.upsertConnector(connector("https://other.example/in", false)))
        .rejects.toMatchObject({ code: "validation_failed", status: 422, message: expect.stringMatching(/secret/) });
      expect(engagement.snapshot().connectors[0]!.configuration).toEqual({ url: "https://receiver.example/in" });

      await engagement.upsertConnector({ ...connector("https://RECEIVER.example:443/in", false), name: "Renamed" });
      expect(engagement.snapshot().connectors[0]).toMatchObject({ name: "Renamed", secret_configured: true });
      await engagement.upsertConnector({ ...connector("https://other.example/in"), secret: "another-long-secret" });
      expect(engagement.snapshot().connectors[0]!.configuration).toEqual({ url: "https://other.example/in" });
      const store = new AsyncSqliteStateStore<EngagementState>({
        path: databasePath, key: `${platform.engine.getProgramDefinition().program_id}:engagement`
      });
      expect((await store.load())!.state.connectors[0]!.secret).toBe("another-long-secret");
      await store.close();
    } finally {
      await platform.close();
    }
  });
});
