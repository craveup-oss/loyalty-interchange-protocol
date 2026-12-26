import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgramFromSetup, type ProgramDefinition, type ProgramSetupAnswers } from "@loyalty-interchange/reference";
import { createDemoPlatform, createDemoProgram, type DemoPlatform } from "@loyalty-interchange/server";
import { SqliteStateStore } from "@loyalty-interchange/storage-sqlite";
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

async function publish(
  platform: DemoPlatform,
  replaceSampleData: boolean,
  program: ProgramDefinition = stampProgram
) {
  const { draft } = await platform.programs.saveDraft(program, "test");
  return platform.programs.publish(draft!.version, "test", { replaceSampleData });
}

/** Copies the database as a crash at this moment would leave it. */
function crashImage(name: string): string {
  const image = join(directory, name);
  const source = new Database(databasePath);
  source.prepare("VACUUM INTO ?").run(image);
  source.close();
  return image;
}

async function expectFinishedReplacement(image: string, programName: string): Promise<void> {
  for (let start = 0; start < 2; start += 1) {
    const platform = await createDemoPlatform({ databasePath: image });
    expect(platform.engine.inspectAdmin()).toMatchObject({
      program: { name: programName }, summary: { active_members: 0, ledger_entries: 0 }
    });
    expect(platform.customerData.snapshot().profiles).toEqual([]);
    expect(platform.locations.listLocations()).toEqual([]);
    expect(platform.programs.sampleRemovalPending()).toBe(false);
    await platform.close();
  }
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

  it("writes nothing when it refuses because of a real guest", async () => {
    const platform = await createDemoPlatform({ databasePath });
    platform.engine.enroll(makeEnroll("real-guest"));
    const { draft } = await platform.programs.saveDraft(stampProgram, "test");
    const stored = (): unknown => {
      const database = new Database(databasePath, { readonly: true });
      const row = database.prepare(
        "SELECT revision, value FROM lip_state WHERE state_key = 'reference:program-management'"
      ).get();
      database.close();
      return row;
    };
    const before = stored();
    await expect(platform.programs.publish(draft!.version, "test", { replaceSampleData: true }))
      .rejects.toThrow(/not sample data/);
    expect(stored()).toEqual(before);
    await platform.close();
  });

  it.each([
    ["a stamp card", stampProgram],
    ["the same currency and units", { ...createDemoProgram(), name: "Corner Coffee Rewards" }]
  ])("finishes a replacement with %s after a crash at either step", async (_label, program) => {
    const platform = await createDemoPlatform({ databasePath });
    const images: string[] = [];
    const saveEngine = platform.store.save.bind(platform.store);
    vi.spyOn(platform.store, "save").mockImplementationOnce((state) => {
      images.push(crashImage("before-engine.db"));
      saveEngine(state);
    });
    const removeMembers = platform.customerData.removeMembers.bind(platform.customerData);
    vi.spyOn(platform.customerData, "removeMembers").mockImplementationOnce(async (ids) => {
      images.push(crashImage("before-profiles.db"));
      await removeMembers(ids);
    });
    await publish(platform, true, program);
    await platform.close();

    expect(images).toHaveLength(2);
    for (const image of [...images, databasePath]) {
      await expectFinishedReplacement(image, "Corner Coffee Rewards");
    }
  });

  it("keeps a guest who joined just before a crash and returns to the old program", async () => {
    const platform = await createDemoPlatform({ databasePath });
    let image = "";
    vi.spyOn(platform.store, "save").mockImplementationOnce(() => {
      image = crashImage("guest-joined.db");
    });
    platform.engine.enroll(makeEnroll("real-guest"));
    const withGuest = platform.engine.exportState();
    platform.engine.replaceState({
      ...withGuest,
      members: withGuest.members.slice(0, 6),
      identity_index: withGuest.identity_index.filter(([, id]) => id !== withGuest.members[6]![0]),
      points: withGuest.points.filter(([id]) => id !== withGuest.members[6]![0])
    });
    await publish(platform, true);
    await platform.close();
    const store = new SqliteStateStore({ path: image, key: "demo-foodservice" });
    store.save(withGuest);
    store.close();

    const restarted = await createDemoPlatform({ databasePath: image });
    expect(restarted.engine.exportState().members).toHaveLength(7);
    expect(restarted.programs.activeProgram().name).toBe("Demo Foodservice Rewards");
    expect(restarted.programs.snapshot().draft?.program).toMatchObject({ name: "Corner Coffee Rewards" });
    expect(restarted.programs.sampleRemovalPending()).toBe(false);
    expect(restarted.customerData.snapshot().profiles.length).toBeGreaterThanOrEqual(6);
    await restarted.close();
  });

  it("does not expose the pending marker", async () => {
    const platform = await createDemoPlatform({ databasePath });
    vi.spyOn(platform.customerData, "removeMembers").mockRejectedValueOnce(new Error("disk full"));
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const published = await publish(platform, true);
    expect(published.active_program.name).toBe("Corner Coffee Rewards");
    expect(platform.programs.sampleRemovalPending()).toBe(true);
    expect(JSON.stringify(platform.programs.snapshot())).not.toContain("sample_removal");
    expect(report).toHaveBeenCalledWith(expect.stringContaining("disk full"));
    report.mockRestore();
    await platform.close();
    await expectFinishedReplacement(databasePath, "Corner Coffee Rewards");
  });
});

describe("one server per database", () => {
  it("refuses a second server, even with reset, and keeps the guests", async () => {
    const platform = await createDemoPlatform({ databasePath });
    platform.engine.enroll(makeEnroll("real-bob"));
    platform.store.save(platform.engine.exportState());
    await expect(createDemoPlatform({ databasePath })).rejects.toThrow(/already in use/);
    await expect(createDemoPlatform({ databasePath, reset: true })).rejects.toThrow(/already in use/);
    await platform.close();

    const reopened = await createDemoPlatform({ databasePath });
    expect(reopened.engine.exportState().members).toHaveLength(7);
    await reopened.close();
  });

  it("releases the database when startup fails", async () => {
    await expect(createDemoPlatform({
      databasePath, program: { ...stampProgram, currency: "dollars" }
    })).rejects.toThrow(/invalid/i);
    await (await createDemoPlatform({ databasePath })).close();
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
      expect((await call("PUT", "program/draft", {
        program: preview.body.program, expected_draft_version: 0
      })).status).toBe(409);
      expect((await call("PUT", "program/draft", {
        program: preview.body.program, expected_draft_version: "latest"
      })).status).toBe(422);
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
