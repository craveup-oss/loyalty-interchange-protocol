import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildProgramFromSetup, type ProgramSetupAnswers } from "@loyalty-interchange/reference";
import { createDemoPlatform, type DemoPlatform } from "@loyalty-interchange/server";
import { startMockServer } from "../../packages/cli/src/mock.js";
import { makeEnroll } from "../fixtures.js";

const answers: ProgramSetupAnswers = {
  restaurant_name: "Corner Coffee",
  currency: "USD",
  model: "stamps",
  reward_threshold: 10,
  reward: { name: "Free coffee", type: "free_item", value_minor_units: 600 },
  typical_order_minor_units: 550
};
const stampProgram = buildProgramFromSetup(answers, "demo-foodservice");

let directory: string;
let databasePath: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "lip-setup-"));
  databasePath = join(directory, "reference.db");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

async function publish(platform: DemoPlatform, replaceSampleData: boolean) {
  const { draft } = await platform.programs.saveDraft(stampProgram, "test");
  return platform.programs.publish(draft!.version, "test", { replaceSampleData });
}

describe("replacing sample data", () => {
  it("swaps the sample points program for a stamp card and survives a restart", async () => {
    const platform = await createDemoPlatform({ databasePath });
    expect(platform.engine.inspectAdmin().summary.active_members).toBe(6);
    await publish(platform, true);
    expect(platform.engine.inspectAdmin()).toMatchObject({
      program: { name: "Corner Coffee Rewards" },
      summary: { active_members: 0, ledger_entries: 0 }
    });
    await platform.close();

    const restarted = await createDemoPlatform({ databasePath });
    expect(restarted.engine.inspectAdmin()).toMatchObject({
      program: { name: "Corner Coffee Rewards" },
      summary: { active_members: 0 }
    });
    await restarted.close();
  });

  it("requires explicit replacement before changing units", async () => {
    const platform = await createDemoPlatform({ databasePath });
    await expect(publish(platform, false)).rejects.toThrow(/primary account unit/);
    expect(platform.engine.inspectAdmin().summary.active_members).toBe(6);
    await platform.close();
  });

  it("never removes a guest who is not sample data", async () => {
    const platform = await createDemoPlatform({ databasePath });
    platform.engine.enroll(makeEnroll("real-guest"));
    const before = platform.engine.exportState();
    await expect(publish(platform, true)).rejects.toThrow(/not sample data/);
    expect(platform.engine.exportState().members).toEqual(before.members);
    expect(platform.engine.exportState().ledger).toEqual(before.ledger);
    expect(platform.programs.snapshot().active_revision).toBe(1);
    await platform.close();
  });

  it("restores sample data when a campaign still needs the old reward", async () => {
    const platform = await createDemoPlatform({ databasePath });
    const segment = await platform.campaigns.upsertSegment({
      name: "Everyone", member_ids: ["demo-member-001"]
    });
    await platform.campaigns.upsertCampaign({
      name: "Welcome", segment_id: segment.segment_id, reward_id: "five-off"
    });
    await expect(publish(platform, true)).rejects.toThrow(/used by campaign/);
    expect(platform.engine.inspectAdmin().summary.active_members).toBe(6);
    await platform.close();
  });

  it("finishes an interrupted replacement on the next start", async () => {
    const platform = await createDemoPlatform({ databasePath });
    const sampleState = platform.engine.exportState();
    await publish(platform, true);
    platform.store.save(sampleState);
    await platform.close();

    const restarted = await createDemoPlatform({ databasePath });
    expect(restarted.engine.inspectAdmin()).toMatchObject({
      program: { name: "Corner Coffee Rewards" },
      summary: { active_members: 0 }
    });
    await restarted.close();
  });
});

describe("setup over HTTP", () => {
  it("previews, drafts, publishes, and imports guests", async () => {
    const server = await startMockServer({
      host: "127.0.0.1", port: 0, apiKey: "lip-dev-key", databasePath
    });
    const call = async (method: string, path: string, body?: unknown, key = "lip-dev-key") => {
      const response = await fetch(`${server.url}/admin/api/v1/${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      return { status: response.status, body: await response.json() as any };
    };
    try {
      expect((await call("GET", "snapshot")).body.workspace)
        .toEqual({ state: "sample", needs_setup: true });
      expect((await call("POST", "setup/preview", { answers }, "wrong-key-value")).status).toBe(401);
      expect((await call("POST", "setup/preview", { answers: {} })).status).toBe(422);

      const preview = await call("POST", "setup/preview", { answers });
      expect(preview.body.simulation.orders_to_reward).toBe(10);
      expect((await call("GET", "snapshot")).body.program.name).toBe("Demo Foodservice Rewards");

      const draft = await call("PUT", "program/draft", { program: preview.body.program });
      expect((await call("POST", "program/publish", {
        expected_draft_version: draft.body.draft.version,
        replace_sample_data: true
      })).status).toBe(200);
      const live = (await call("GET", "snapshot")).body;
      expect(live).toMatchObject({
        program: { name: "Corner Coffee Rewards" },
        workspace: { state: "empty", needs_setup: false },
        members: [],
        customer_data: { profiles: [], events: [] }
      });
      expect((await call("GET", "locations")).body.locations).toEqual([]);

      const imported = await call("POST", "setup/members", {
        idempotency_key: "first-import",
        csv: "member_id,display_name\nguest-1,Ada"
      });
      expect(imported).toMatchObject({ status: 201, body: { import: { created: 1, failed: 0 } } });
      expect((await call("POST", "setup/members", {})).status).toBe(422);
      expect((await call("GET", "snapshot")).body.workspace.state).toBe("in_use");
    } finally {
      await server.close();
    }
  });
});
