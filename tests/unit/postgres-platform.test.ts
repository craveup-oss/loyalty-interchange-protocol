import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildProgramFromSetup } from "@loyalty-interchange/reference";
import { createPostgresProtocolPlatform } from "@loyalty-interchange/server";
import { makeEnroll, makeMembershipProgram } from "../fixtures.js";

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
});
