import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { LoyaltyEngine, buildProgramFromSetup } from "@loyalty-interchange/reference";
import { createDemoProgram, createPostgresProtocolPlatform } from "@loyalty-interchange/server";
import { withTenantTransaction } from "@loyalty-interchange/storage-postgres";
import { expectGuestForgotten, openGuestMessages, personal } from "../erased-guest-messages.js";
import { makeContext, makeEnroll, makeMembershipProgram } from "../fixtures.js";

const postgresDescribe = process.env["LIP_TEST_POSTGRES_URL"] ? describe : describe.skip;

postgresDescribe("Postgres protocol platform with admin services", () => {
  it("wires tenant-scoped admin services and persists engine + admin state across restart", async () => {
    const connectionString = process.env["LIP_TEST_POSTGRES_URL"]!;
    const tenantId = `test-platform-${randomUUID()}`;
    const program = makeMembershipProgram();

    const first = await createPostgresProtocolPlatform({
      connectionString,
      tenantId,
      seed: false,
      program
    });
    try {
      expect(first.programs.activeProgram().program_id).toBe(program.program_id);
      expect(first.access.rootPrincipal().tenant_id).toBe(tenantId);

      await first.executeEngineOperation(() =>
        first.engine.enroll(makeEnroll("postgres-platform-enroll"))
      );
      const membership = await first.memberships.grant({
        member_id: "member-001",
        plan_id: "premium",
        valid_until: "2099-01-01T00:00:00.000Z"
      }, "test-admin");
      expect(membership.status).toBe("active");
      await first.locations.upsertLocation({
        location_id: "location-42",
        name: "Downtown Drive-Thru",
        franchisee_id: "franchisee-7"
      }, "test-admin");
    } finally {
      await first.close();
    }

    const second = await createPostgresProtocolPlatform({
      connectionString,
      tenantId,
      seed: false,
      program
    });
    try {
      expect(second.memberships.snapshot().audit.map(({ action }) => action))
        .toContain("membership.granted");
      expect(second.memberships.snapshot().memberships).toEqual(expect.arrayContaining([
        expect.objectContaining({
          member_id: "member-001",
          membership: expect.objectContaining({ plan_id: "premium", status: "active" })
        })
      ]));
      expect(second.locations.snapshot().locations).toEqual([
        expect.objectContaining({
          location_id: "location-42",
          name: "Downtown Drive-Thru",
          franchisee_id: "franchisee-7",
          active: true
        })
      ]);
    } finally {
      await second.close();
    }
  });

  it("cleans up a member erased by an earlier version when the server starts", async () => {
    const options = {
      connectionString: process.env["LIP_TEST_POSTGRES_URL"]!, tenantId: `test-erase-${randomUUID()}`, seed: false, program: makeMembershipProgram()
    };
    const first = await createPostgresProtocolPlatform(options);
    await first.customerData.upsertProfile({ member_id: "guest-1", email: "ana@example.test" });
    await first.executeEngineOperation(() => first.engine.eraseMember("guest-1"));
    expect(first.customerData.profile("guest-1")).toBeDefined();
    await first.close();

    const second = await createPostgresProtocolPlatform(options);
    try {
      expect(second.customerData.profile("guest-1")).toBeUndefined();
      expect(second.engine.inspectMemberErasure("guest-1").erased).toBe(true);
    } finally {
      await second.close();
    }
  });

  describe("message jobs of an erased guest", () => {
    const open = async () => {
      const connectionString = process.env["LIP_TEST_POSTGRES_URL"]!;
      const options = { connectionString, tenantId: `test-erase-messages-${randomUUID()}`, seed: false, allowPrivateWebhookNetworks: true };
      const pool = new Pool({ connectionString });
      const stored = () => withTenantTransaction(pool, options.tenantId, async (client) => {
        const tables = await client.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.columns
           WHERE table_schema = current_schema() AND column_name = 'tenant_id' AND table_name LIKE 'lip_%'`
        );
        const rows: unknown[] = [];
        for (const { table_name: table } of tables.rows) rows.push((await client.query(`SELECT * FROM "${table}"`)).rows);
        return JSON.stringify(rows);
      });
      return { options, pool, stored, platform: await createPostgresProtocolPlatform(options) };
    };

    it("forgets what the jobs keep, and sends the guest nothing more", async () => {
      const { pool, stored, platform } = await open();
      const messages = await openGuestMessages(platform);
      try {
        await expectGuestForgotten(platform, messages, stored);
      } finally {
        await messages.close();
        await platform.close();
        await pool.end();
      }
    });

    it("does not answer erased while an earlier write of the guest's message is still on its way", async () => {
      const { options, pool, stored, platform } = await open();
      const messages = await openGuestMessages(platform);
      // A guest nothing is stored about yet, so only the write on its way can hold her words.
      const guest = { member_id: "guest-3" };
      await platform.customerData.upsertProfile({ ...guest, display_name: "Cleo", email: "cleo@example.test" });
      await platform.campaigns.upsertSegment({ segment_id: "cleo", name: "One more guest", member_ids: ["guest-3"] });
      // The lock a save of the message jobs takes, so the next save waits for this connection.
      const wanted = "(SELECT pg_catalog.hashtextextended($1, 0) AS key) AS wanted";
      const lock = [`lip:state:${options.tenantId}:engagement`];
      const holder = await pool.connect();
      const until = async (reached: () => boolean | Promise<boolean>) => {
        while (!(await reached())) await new Promise((resolve) => setTimeout(resolve, 5));
      };
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT pg_catalog.pg_advisory_xact_lock(key) FROM ${wanted}`, lock);
        const queued = messages.queue("cleo-slow", "cleo", "See you soon Cleo", "transactional");
        await until(async () => (await pool.query(
          `SELECT 1 FROM pg_locks, ${wanted}
           WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
             AND classid::bigint = ((key >> 32) & 4294967295) AND objid::bigint = (key & 4294967295)`,
          lock
        )).rowCount === 1);
        const erasing = messages.send("/admin/api/v1/members/erase", guest);
        // The erase has reached the message jobs once their words are gone from memory.
        await until(() => platform.engagement.snapshot().jobs.some(({ idempotency_key, content }) =>
          idempotency_key === "cleo-slow" && !("text" in content)));
        expect(await stored()).not.toMatch(/See you soon Cleo/);

        expect((await messages.send("/admin/api/v1/members/inspect", guest)).body).toMatchObject({ erased: false });
        await holder.query("COMMIT");
        await queued;
        expect((await erasing).body).toMatchObject({ erased: true });
        expect((await messages.send("/admin/api/v1/members/inspect", guest)).body).toMatchObject({ erased: true });
        expect(await stored()).not.toMatch(/Cleo|cleo@example/);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await messages.close();
        await platform.close();
        await pool.end();
      }
    });

    it("cleans up after a guest erased by an earlier version when the server starts", async () => {
      const { options, pool, stored, platform: before } = await open();
      const messages = await openGuestMessages(before);
      // Earlier versions erased the member record, the profile and the webhook copies only.
      await before.executeEngineOperation(() => before.engine.eraseMember("guest-1"));
      await before.customerData.forgetMembers(new Set(["guest-1"]));
      expect((await messages.send("/admin/api/v1/members/inspect", { member_id: "guest-1" })).body).toMatchObject({ erased: false });
      expect(await stored()).toMatch(personal);
      await messages.close();
      await before.close();

      const after = await createPostgresProtocolPlatform(options);
      try {
        expect(await stored()).not.toMatch(personal);
        expect(after.engagement.holdsDetails("guest-1")).toBe(false);
      } finally {
        await after.close();
        await pool.end();
      }
    });
  });

  it("refuses a balance it could not read back, and keeps serving and restarting", async () => {
    const connectionString = process.env["LIP_TEST_POSTGRES_URL"]!;
    const options = { connectionString, tenantId: `test-range-${randomUUID()}`, seed: false, program: makeMembershipProgram() };
    const adjustment = (id: string, amount: number) => ({
      context: makeContext(`range-${id}`), member_id: "member-001", program_id: "demo-foodservice", adjustment_id: id,
      amount, classification: "correction" as const, reason: "Synthetic", qualifies_for_tier: false
    });
    const first = await createPostgresProtocolPlatform(options);
    try {
      await first.executeEngineOperation(() => first.engine.enroll(makeEnroll("range-enroll")));
      await first.executeEngineOperation(() => first.engine.postManualAdjustment(adjustment("start", 50)));
      await expect(first.executeEngineOperation(() =>
        first.engine.postManualAdjustment(adjustment("over", Number.MAX_SAFE_INTEGER))
      )).rejects.toMatchObject({ code: "invalid_state", status: 422 });
      expect((await first.executeEngineOperation(() => first.engine.inspectAdmin())).members[0]!.balance.amount).toBe(50);

      const stored = (await first.store.load())!;
      const unsafe = structuredClone(stored.state);
      unsafe.points[0]![1] = Number.MAX_SAFE_INTEGER + 1;
      await expect(first.store.save(unsafe, stored.revision)).rejects.toThrow(/safe integer range/);
    } finally {
      await first.close();
    }
    const second = await createPostgresProtocolPlatform(options);
    try {
      expect(await second.readEngineSnapshot((engine) => engine.inspectAdmin().members[0]!.balance.amount)).toBe(50);
    } finally {
      await second.close();
    }
  });

  // Each start used to rewrite this state, which stopped other servers with a revision conflict.
  it("does not rewrite saved state when a server restarts", async () => {
    const connectionString = process.env["LIP_TEST_POSTGRES_URL"]!;
    const tenantId = `test-restart-${randomUUID()}`;
    const pool = new Pool({ connectionString });
    const startAndReadRevisions = async () => {
      await (await createPostgresProtocolPlatform({ connectionString, tenantId, seed: false })).close();
      const saved = await withTenantTransaction(pool, tenantId, (client) => client.query(
        // webhook-subscriptions is saved without a revision check, so it cannot conflict.
        `SELECT state_key, revision FROM lip_platform_state
         WHERE tenant_id = $1 AND state_key <> 'webhook-subscriptions' ORDER BY state_key`,
        [tenantId]
      ));
      return saved.rows;
    };
    try {
      const first = await startAndReadRevisions();
      expect(first.length).toBeGreaterThan(0);
      expect(await startAndReadRevisions()).toEqual(first);
    } finally {
      await pool.end();
    }
  });

  it("isolates admin state between tenants sharing one database", async () => {
    const connectionString = process.env["LIP_TEST_POSTGRES_URL"]!;
    const program = makeMembershipProgram();
    const tenantA = `test-platform-${randomUUID()}`;
    const tenantB = `test-platform-${randomUUID()}`;

    const platformA = await createPostgresProtocolPlatform({
      connectionString, tenantId: tenantA, seed: false, program
    });
    try {
      await platformA.executeEngineOperation(() =>
        platformA.engine.enroll(makeEnroll("tenant-a-enroll"))
      );
      await platformA.memberships.grant({
        member_id: "member-001",
        plan_id: "premium",
        valid_until: "2099-01-01T00:00:00.000Z"
      }, "tenant-a-admin");
      await platformA.locations.upsertLocation({
        location_id: "location-a",
        name: "Tenant A Flagship"
      }, "tenant-a-admin");
    } finally {
      await platformA.close();
    }

    const platformB = await createPostgresProtocolPlatform({
      connectionString, tenantId: tenantB, seed: false, program
    });
    try {
      expect(platformB.memberships.snapshot().audit).toEqual([]);
      expect(platformB.locations.snapshot().locations).toEqual([]);
    } finally {
      await platformB.close();
    }
  });

  it("replaces sample guests on publish, but never a real guest", async () => {
    const connectionString = process.env["LIP_TEST_POSTGRES_URL"]!;
    const stampProgram = buildProgramFromSetup({
      restaurant_name: "Corner Coffee",
      currency: "USD",
      model: "stamps",
      reward_threshold: 10,
      reward: { name: "Free coffee", type: "free_item", value_minor_units: 600 },
      typical_order_minor_units: 550
    }, "demo-foodservice");
    const open = (tenantId: string) => createPostgresProtocolPlatform({ connectionString, tenantId });
    const publish = async (platform: Awaited<ReturnType<typeof open>>) => {
      const { draft } = await platform.programs.saveDraft(stampProgram, "test");
      await platform.programs.publish(draft!.version, "test", { replaceSampleData: true });
    };

    const sampleTenant = `test-platform-${randomUUID()}`;
    const sample = await open(sampleTenant);
    try {
      expect(sample.engine.inspectAdmin().summary.active_members).toBe(6);
      await publish(sample);
    } finally {
      await sample.close();
    }
    const restarted = await open(sampleTenant);
    try {
      expect(restarted.engine.inspectAdmin()).toMatchObject({
        program: { name: "Corner Coffee Rewards" }, summary: { active_members: 0 }
      });
    } finally {
      await restarted.close();
    }

    const inUse = await open(`test-platform-${randomUUID()}`);
    try {
      await inUse.executeEngineOperation(() => inUse.engine.enroll(makeEnroll("real-guest")));
      await expect(publish(inUse)).rejects.toThrow(/not sample data/);
      const members = await inUse.readEngineSnapshot((engine) => engine.exportState().members.length);
      expect(members).toBe(7);
      expect(inUse.engine.exportState().members).toHaveLength(7);
    } finally {
      await inUse.close();
    }
  });

  it("finishes an interrupted sample replacement, or undoes it for a real guest", async () => {
    const connectionString = process.env["LIP_TEST_POSTGRES_URL"]!;
    const open = (tenantId: string) => createPostgresProtocolPlatform({ connectionString, tenantId });
    const interrupt = async (tenantId: string, realGuest: boolean): Promise<void> => {
      const platform = await open(tenantId);
      const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const samples = platform.engine.exportState();
        const { draft } = await platform.programs.saveDraft(
          { ...createDemoProgram(), name: "Corner Coffee" }, "test"
        );
        vi.spyOn(platform.customerData, "removeMembers").mockRejectedValueOnce(new Error("crash"));
        await platform.programs.publish(draft!.version, "test", { replaceSampleData: true });
        const scratch = new LoyaltyEngine(createDemoProgram(), { state: samples });
        if (realGuest) scratch.enroll(makeEnroll("real-guest"));
        const stored = await platform.store.load();
        await platform.store.save(scratch.exportState(), stored!.revision);
      } finally {
        report.mockRestore();
        await platform.close();
      }
    };

    const sampleTenant = `test-platform-${randomUUID()}`;
    await interrupt(sampleTenant, false);
    const finished = await open(sampleTenant);
    try {
      expect(finished.programs.activeProgram().name).toBe("Corner Coffee");
      expect(finished.engine.exportState().members).toEqual([]);
      expect(finished.customerData.snapshot().profiles).toEqual([]);
      expect(finished.locations.listLocations()).toEqual([]);
      expect(finished.programs.sampleRemovalPending()).toBe(false);
    } finally {
      await finished.close();
    }

    const guestTenant = `test-platform-${randomUUID()}`;
    await interrupt(guestTenant, true);
    const undone = await open(guestTenant);
    try {
      expect(undone.programs.activeProgram().name).toBe("Demo Foodservice Rewards");
      expect(undone.engine.exportState().members).toHaveLength(7);
      expect(undone.programs.sampleRemovalPending()).toBe(false);
    } finally {
      await undone.close();
    }
  });
});
