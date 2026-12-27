import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import { AsyncSqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import {
  CampaignService,
  EngagementService,
  type CampaignState,
  type EngagementState,
  type MessagingConnectorAdapter
} from "@loyalty-interchange/server";
import { makeProgram } from "../fixtures.js";

describe("connectors whose credential is a connection, not a shared secret", () => {
  let directory: string;
  let campaigns: CampaignService;
  let engagement: EngagementService;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "lip-connection-credential-"));
    const path = join(directory, "reference.db");
    const engine = new LoyaltyEngine(makeProgram());
    campaigns = await CampaignService.create({
      store: new AsyncSqliteStateStore<CampaignState>({ path, key: "campaigns" }), engine, persistEngine: () => undefined, reset: true
    });
    const connected: MessagingConnectorAdapter = { type: "connected", requiresSecret: false, deliver: async () => undefined };
    const shared: MessagingConnectorAdapter = { type: "shared", deliver: async () => undefined };
    engagement = await EngagementService.create({
      store: new AsyncSqliteStateStore<EngagementState>({ path, key: "engagement" }), engine, campaigns, reset: true, schedulerIntervalMs: false, adapters: [connected, shared]
    });
  });

  afterEach(async () => {
    await engagement.close();
    await campaigns.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("creates a connector without a secret when its adapter says none is needed", async () => {
    await expect(engagement.upsertConnector({ connector_id: "mail", name: "Mail", type: "connected", configuration: {} }))
      .resolves.toMatchObject({ connector_id: "mail", type: "connected", active: true });
    expect(engagement.snapshot().connectors).toEqual([expect.objectContaining({ connector_id: "mail", secret_configured: false })]);
  });

  it("still refuses a new connector without a secret for every other adapter", async () => {
    await expect(engagement.upsertConnector({ name: "Shared", type: "shared", configuration: {} }))
      .rejects.toThrowError(/secret is required/);
    await expect(engagement.upsertConnector({ name: "Hook", type: "webhook", configuration: { url: "https://hooks.example.test/in" } }))
      .rejects.toThrowError(/secret is required/);
  });

  it("refuses to change a connector to a type that needs a secret it does not have", async () => {
    await engagement.upsertConnector({ connector_id: "mail", name: "Mail", type: "connected", configuration: {} });
    const webhook = { connector_id: "mail", name: "Mail", type: "webhook", configuration: { url: "https://hooks.example.test/in" } };
    await expect(engagement.upsertConnector(webhook)).rejects.toThrowError(/secret is required/);
    expect(engagement.snapshot().connectors[0]).toMatchObject({ type: "connected" });
    await expect(engagement.upsertConnector({ ...webhook, secret: "sixteen-byte-secret" })).resolves.toMatchObject({ type: "webhook" });
    // The secret is kept, so a later edit does not ask for it again.
    await expect(engagement.upsertConnector({ ...webhook, name: "Hook" })).resolves.toMatchObject({ name: "Hook" });
  });
});
