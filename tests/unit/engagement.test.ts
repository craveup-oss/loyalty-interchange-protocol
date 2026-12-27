import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import { AsyncSqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import {
  CampaignService,
  EngagementService,
  engagementAnalytics,
  memberExport,
  type CampaignState,
  type ConnectorDelivery,
  type EngagementState,
  type MessagingConnectorAdapter
} from "@loyalty-interchange/server";
import { makeContext, makeEnroll, makeOrder, makeProgram, MutableClock } from "../fixtures.js";

class RecordingAdapter implements MessagingConnectorAdapter {
  public readonly type = "recording";
  public readonly deliveries: ConnectorDelivery[] = [];

  public async deliver(input: { delivery: ConnectorDelivery }): Promise<void> {
    this.deliveries.push(structuredClone(input.delivery));
  }
}

describe("engagement integrations", () => {
  it("queues consent-aware segment messages, delivers idempotently, and persists jobs", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-engagement-"));
    const path = join(directory, "reference.db");
    const engine = new LoyaltyEngine(makeProgram());
    const consented = makeEnroll("engagement-consented");
    consented.attributes = {
      email: "=formula@example.com",
      marketing_consent: true
    };
    engine.enroll(consented);
    const unconsented = makeEnroll("engagement-unconsented");
    unconsented.member_id = "member-002";
    unconsented.identity.value = "guest-token-002";
    unconsented.attributes = {
      email: "private@example.com",
      marketing_consent: false
    };
    engine.enroll(unconsented);
    const campaigns = await CampaignService.create({
      store: new AsyncSqliteStateStore<CampaignState>({
        path,
        key: `${engine.getProgramDefinition().program_id}:campaigns`
      }),
      engine,
      persistEngine: () => undefined,
      reset: true
    });
    await campaigns.upsertSegment({
      segment_id: "all-members",
      name: "All members",
      member_ids: ["member-001", "member-002"]
    });
    const adapter = new RecordingAdapter();
    const makeEngagementStore = (): AsyncSqliteStateStore<EngagementState> =>
      new AsyncSqliteStateStore<EngagementState>({
        path,
        key: `${engine.getProgramDefinition().program_id}:engagement`
      });
    let engagement = await EngagementService.create({
      store: makeEngagementStore(),
      engine,
      campaigns,
      reset: true,
      schedulerIntervalMs: false,
      adapters: [adapter]
    });
    try {
      const connector = await engagement.upsertConnector({
        connector_id: "crm",
        name: "CRM",
        type: "recording",
        configuration: { audience: "loyalty" },
        secret: "sixteen-byte-secret"
      });
      expect(connector).not.toHaveProperty("secret");
      expect(JSON.stringify(engagement.snapshot())).not.toContain("sixteen-byte-secret");

      const queued = await engagement.enqueue({
        idempotency_key: "message-once",
        connector_id: "crm",
        segment_id: "all-members",
        template_id: "points-update",
        content: { text: "You earned points" }
      });
      expect(queued.deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({ member_id: "member-001", status: "pending" }),
        expect.objectContaining({
          member_id: "member-002",
          status: "skipped",
          error: "marketing_consent_required"
        })
      ]));
      const repeated = await engagement.enqueue({
        idempotency_key: "message-once",
        connector_id: "crm",
        segment_id: "all-members",
        template_id: "points-update",
        content: { text: "You earned points" }
      });
      expect(repeated.job_id).toBe(queued.job_id);
      await expect(engagement.enqueue({
        idempotency_key: "message-once",
        connector_id: "crm",
        segment_id: "all-members",
        template_id: "changed",
        content: { text: "Changed" }
      })).rejects.toThrowError(/different facts/);

      const completed = await engagement.runJob(queued.job_id);
      expect(completed.status).toBe("completed");
      expect(adapter.deliveries).toHaveLength(1);
      expect(adapter.deliveries[0]).toMatchObject({
        member: { member_id: "member-001" },
        purpose: "marketing"
      });

      await engagement.close();
      engagement = await EngagementService.create({
        store: makeEngagementStore(),
        engine,
        campaigns,
        schedulerIntervalMs: false,
        adapters: [adapter]
      });
      expect(engagement.snapshot().jobs[0]).toMatchObject({
        job_id: queued.job_id,
        status: "completed"
      });
      await expect(engagement.removeConnector("crm")).resolves.toBe(true);
    } finally {
      await engagement.close();
      await campaigns.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not send a queued marketing message after the guest opts out", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-engagement-stop-"));
    const path = join(directory, "reference.db");
    const engine = new LoyaltyEngine(makeProgram());
    const enrollment = makeEnroll("engagement-stop");
    enrollment.attributes = { email: "guest@example.test", marketing_consent: true };
    engine.enroll(enrollment);
    const campaigns = await CampaignService.create({
      store: new AsyncSqliteStateStore<CampaignState>({ path, key: "campaigns" }), engine, persistEngine: () => undefined, reset: true
    });
    await campaigns.upsertSegment({ segment_id: "all", name: "All", member_ids: ["member-001"] });
    const adapter = new RecordingAdapter();
    const engagement = await EngagementService.create({
      store: new AsyncSqliteStateStore<EngagementState>({ path, key: "engagement" }), engine, campaigns, reset: true, schedulerIntervalMs: false, adapters: [adapter]
    });
    try {
      await engagement.upsertConnector({ connector_id: "crm", name: "CRM", type: "recording", configuration: {}, secret: "sixteen-byte-secret" });
      const queue = (purpose: "marketing" | "transactional") => engagement.enqueue({
        idempotency_key: purpose, connector_id: "crm", segment_id: "all", template_id: "hello", content: {}, purpose
      });
      const [marketing, receipt] = [await queue("marketing"), await queue("transactional")];
      engine.setMarketingConsent("member-001", false);

      expect((await engagement.runJob(marketing.job_id)).deliveries).toEqual([
        expect.objectContaining({ status: "skipped", error: "marketing_consent_required" })
      ]);
      expect((await engagement.runJob(receipt.job_id)).status).toBe("completed");
      expect(adapter.deliveries.map(({ purpose }) => purpose)).toEqual(["transactional"]);
    } finally {
      await engagement.close();
      await campaigns.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("stops at a guest who opts out while a marketing job is sending, and never markets to closed accounts", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-engagement-midrun-"));
    const path = join(directory, "reference.db");
    const engine = new LoyaltyEngine(makeProgram());
    const ids = ["first", "second", "closed"];
    for (const id of ids) {
      const enrollment = makeEnroll(`midrun-${id}`);
      enrollment.member_id = id;
      enrollment.identity.value = id;
      enrollment.attributes = { email: `${id}@example.test`, marketing_consent: true };
      engine.enroll(enrollment);
    }
    const campaigns = await CampaignService.create({
      store: new AsyncSqliteStateStore<CampaignState>({ path, key: "campaigns" }), engine, persistEngine: () => undefined, reset: true
    });
    await campaigns.upsertSegment({ segment_id: "all", name: "All", member_ids: ids });
    const sent: string[] = [];
    const adapter: MessagingConnectorAdapter = {
      type: "recording",
      deliver: async ({ delivery }) => {
        sent.push(delivery.member.member_id);
        engine.setMarketingConsent("second", false);
      }
    };
    const engagement = await EngagementService.create({
      store: new AsyncSqliteStateStore<EngagementState>({ path, key: "engagement" }), engine, campaigns, reset: true, schedulerIntervalMs: false, adapters: [adapter]
    });
    try {
      await engagement.upsertConnector({ connector_id: "crm", name: "CRM", type: "recording", configuration: {}, secret: "sixteen-byte-secret" });
      const job = await engagement.enqueue({ idempotency_key: "midrun", connector_id: "crm", segment_id: "all", template_id: "hello", content: {}, purpose: "marketing" });
      engine.cancelMember("closed");
      await engagement.runJob(job.job_id);
      expect(sent).toEqual(["first"]);
      const exported = JSON.stringify(memberExport(engine, { format: "json", marketingOnly: true }));
      expect(exported).toContain("first@example.test");
      expect(exported).not.toMatch(/second@|closed@/);
    } finally {
      await engagement.close();
      await campaigns.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("aggregates engagement analytics and exports consent-safe CRM rows", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-engagement-analytics-"));
    const path = join(directory, "reference.db");
    const engine = new LoyaltyEngine(makeProgram());
    const enrollment = makeEnroll("analytics-enroll");
    enrollment.attributes = { email: "+customer@example.com", marketing_consent: true };
    engine.enroll(enrollment);
    const campaigns = await CampaignService.create({
      store: new AsyncSqliteStateStore<CampaignState>({
        path,
        key: `${engine.getProgramDefinition().program_id}:campaigns`
      }),
      engine,
      persistEngine: () => undefined,
      reset: true
    });
    try {
      const analytics = engagementAnalytics(engine, campaigns);
      expect(analytics.members).toEqual({
        total: 1,
        active: 1,
        marketing_consented: 1
      });
      expect(memberExport(engine, { format: "json", marketingOnly: true })).toEqual([
        expect.objectContaining({ member_id: "member-001", marketing_consent: true })
      ]);
      const csv = memberExport(engine, { format: "csv", marketingOnly: true }) as string;
      expect(csv).toContain("\"'+customer@example.com\"");
    } finally {
      await campaigns.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("counts expired reservations in reward analytics", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-engagement-expired-"));
    const path = join(directory, "reference.db");
    const clock = new MutableClock();
    const engine = new LoyaltyEngine(makeProgram(), { clock });
    engine.enroll(makeEnroll("analytics-expired-enroll"));
    engine.postAccrual({
      context: makeContext("analytics-expired-accrual"),
      member_id: "member-001",
      order: makeOrder()
    });
    engine.reserve({
      context: makeContext("analytics-expired-reserve"),
      redemption_id: "redemption-analytics-expired",
      member_id: "member-001",
      reward_id: "one-dollar-off",
      order: makeOrder()
    });
    clock.advance(300);
    const campaigns = await CampaignService.create({
      store: new AsyncSqliteStateStore<CampaignState>({
        path,
        key: `${engine.getProgramDefinition().program_id}:campaigns`
      }),
      engine,
      persistEngine: () => undefined,
      reset: true
    });
    try {
      const analytics = engagementAnalytics(engine, campaigns);
      expect(analytics.rewards).toEqual([
        { reward_id: "one-dollar-off", reserved: 0, captured: 0, reversed: 0, expired: 1 }
      ]);
    } finally {
      await campaigns.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
