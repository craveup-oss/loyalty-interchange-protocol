import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect } from "vitest";
import {
  startReferenceServer,
  type ConnectorDelivery,
  type DemoPlatform,
  type MessageJob,
  type PostgresProtocolPlatform
} from "@loyalty-interchange/server";

/** Everything the scenario below records about the guest who is erased. */
export const personal = /Ana|ana@example|5550101|allergy|web-form/;

type Platform = DemoPlatform | PostgresProtocolPlatform;

/**
 * Gives guest-1 (Ana) a profile, messages in every state and a campaign reward,
 * next to guest-2 who stays. Messages go to a local receiver through the real routes.
 */
export async function openGuestMessages(platform: Platform) {
  let receiverStatus = 200;
  const received: string[] = [];
  const receiver = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    request.on("end", () => {
      received.push((JSON.parse(body) as ConnectorDelivery).member.member_id);
      response.statusCode = receiverStatus;
      response.end();
    });
  }).listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const running = await startReferenceServer(platform.engine, {
    apiKey: "erase-key",
    ...("executeEngineOperation" in platform
      ? { executeEngineOperation: platform.executeEngineOperation }
      : { persistState: (state) => platform.store.save(state) }),
    admin: {
      campaigns: platform.campaigns, customerData: platform.customerData, engagement: platform.engagement,
      access: platform.access, webhookManager: platform.webhooks
    }
  });
  const send = async (path: string, body: unknown, method = "POST") => {
    const response = await fetch(`${running.url}${path}`, {
      method, headers: { authorization: "Bearer erase-key", "content-type": "application/json" }, body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const queue = async (key: string, segment: string, text: string, purpose: MessageJob["purpose"]) => {
    const queued = await send("/admin/api/v1/engagement/messages", {
      idempotency_key: key, connector_id: "crm", segment_id: segment, template_id: "note", content: { text }, purpose
    });
    expect(queued.status).toBe(201);
    return queued.body as unknown as MessageJob;
  };
  const run = async (job: MessageJob, status = 200) => {
    receiverStatus = status;
    return (await send("/admin/api/v1/engagement/messages/run", { job_id: job.job_id })).body as unknown as MessageJob;
  };
  const job = (queued: MessageJob) => platform.engagement.snapshot().jobs.find(({ job_id }) => job_id === queued.job_id)!;

  await platform.customerData.upsertProfile({
    member_id: "guest-1", external_id: "Ana-external", display_name: "Ana", email: "ana@example.test", phone: "+15555550101",
    attributes: { note: "allergy" }, consent: { marketing: true, source: "web-form" }
  });
  await platform.customerData.ingestEvent({
    idempotency_key: "visit-1", member_id: "guest-1", type: "visit.completed", value_minor_units: 900, properties: { table: "Ana" }
  });
  await platform.customerData.upsertProfile({ member_id: "guest-2", email: "ben@example.test", consent: { marketing: true, source: "till" } });
  // The second row is refused; neither row may leave her details in the import record.
  expect(await platform.customerData.importMembers({
    idempotency_key: "import-1",
    rows: [
      { member_id: "guest-1", display_name: "Ana", email: "ana@example.test", phone: "+15555550101", attributes: { note: "allergy" } },
      { member_id: "Ana allergy", email: "ana@example.test" }
    ]
  })).toMatchObject({ status: "partial", updated: 1, failed: 1 });
  await platform.campaigns.upsertSegment({ segment_id: "solo", name: "One guest", member_ids: ["guest-1"] });
  await platform.campaigns.upsertSegment({ segment_id: "pair", name: "Two guests", member_ids: ["guest-1", "guest-2"] });
  await platform.campaigns.upsertCampaign({ campaign_id: "treat", name: "Treat", reward_id: "five-off", segment_id: "solo" });
  await platform.campaigns.runCampaign("treat", "owner");
  expect((await send("/admin/api/v1/engagement/connectors", {
    connector_id: "crm", name: "CRM", type: "webhook", configuration: { url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/crm` },
    secret: "sixteen-byte-secret"
  }, "PUT")).status).toBe(200);

  const failed = await queue("solo-failed", "solo", "Ana, your allergy card is ready", "transactional");
  expect((await run(failed, 500)).deliveries).toEqual([expect.objectContaining({ status: "failed" })]);
  const sent = await queue("solo-sent", "solo", "Thank you Ana", "marketing");
  expect((await run(sent)).status).toBe("completed");
  const waiting = await queue("solo-waiting", "solo", "Happy birthday Ana", "transactional");
  const shared = await queue("pair-waiting", "pair", "We miss you", "marketing");

  return {
    send, queue, run, job, received, failed, sent, waiting, shared,
    close: async () => {
      await running.close();
      receiver.close();
    }
  };
}

/** Erases Ana through the real route, then checks storage, the answer to inspect, and what is sent afterwards. */
export async function expectGuestForgotten(
  platform: Platform,
  messages: Awaited<ReturnType<typeof openGuestMessages>>,
  stored: () => Promise<string>
): Promise<void> {
  const guest = { member_id: "guest-1" };
  const forgotten = [{ delivery_id: expect.any(String), member_id: "guest-1", status: "skipped", attempts: expect.any(Number), error: "member_erased" }];
  expect(await stored()).toMatch(personal);
  const alreadySent = messages.received.length;

  expect((await messages.send("/admin/api/v1/members/erase", guest)).body).toMatchObject({ erased: true });
  await platform.webhooks.flush();
  expect(await stored()).not.toMatch(personal);
  expect((await messages.send("/admin/api/v1/members/inspect", guest)).body).toMatchObject({ erased: true });

  // Nothing waiting for her is sent, by hand or by the scheduler; the other guest still gets theirs.
  await messages.run(messages.waiting);
  await platform.engagement.runDueJobs();
  expect(messages.received.slice(alreadySent)).toEqual(["guest-2"]);

  expect(messages.job(messages.failed)).toMatchObject({ content: {}, status: "completed" });
  expect(messages.job(messages.failed).deliveries).toEqual(forgotten);
  expect(messages.job(messages.waiting)).toMatchObject({ content: {}, status: "completed" });
  expect(messages.job(messages.waiting).deliveries).toEqual(forgotten);
  // What was sent stays on record as sent, without the words.
  expect(messages.job(messages.sent)).toMatchObject({ content: {}, status: "completed" });
  expect(messages.job(messages.sent).deliveries).toEqual([
    { delivery_id: expect.any(String), member_id: "guest-1", status: "delivered", attempts: 1, delivered_at: expect.any(String) }
  ]);
  // A message that also went to someone else keeps its words.
  expect(messages.job(messages.shared)).toMatchObject({ content: { text: "We miss you" }, status: "completed" });
  expect(messages.job(messages.shared).deliveries).toEqual([
    ...forgotten, expect.objectContaining({ member_id: "guest-2", status: "delivered" })
  ]);

  // Writing to her again stores nothing new, and asking twice is not a conflict.
  const late = await messages.queue("solo-late", "solo", "Welcome back Ana", "transactional");
  expect(late).toMatchObject({ content: {}, status: "completed", deliveries: forgotten });
  expect((await messages.queue("solo-late", "solo", "Welcome back Ana", "transactional")).job_id).toBe(late.job_id);
  expect((await messages.queue("solo-waiting", "solo", "Happy birthday Ana", "transactional")).job_id).toBe(messages.waiting.job_id);
  expect(messages.received.slice(alreadySent)).toEqual(["guest-2"]);
  expect(await stored()).not.toMatch(personal);
  expect((await messages.send("/admin/api/v1/members/inspect", guest)).body).toMatchObject({ erased: true });
}
