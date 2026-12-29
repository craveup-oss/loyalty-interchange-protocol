import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  createPostgresProtocolPlatform,
  startReferenceServer,
  type AccessControlService
} from "@loyalty-interchange/server";
import { makeProgram } from "../fixtures.js";

const connectionString = process.env["LIP_TEST_POSTGRES_URL"];
const postgresDescribe = connectionString ? describe : describe.skip;

async function openServer(tenantId: string, url = connectionString!) {
  const platform = await createPostgresProtocolPlatform({
    connectionString: url, tenantId, seed: false, program: makeProgram()
  });
  const running = await startReferenceServer(platform.engine, {
    apiKey: "postgres-access-root-key",
    rateLimit: false,
    executeEngineOperation: platform.executeEngineOperation,
    readEngineSnapshot: platform.readEngineSnapshot,
    admin: { access: platform.access, storage: platform.store.status }
  });
  return {
    access: platform.access,
    status: async (secret: string) => (await fetch(`${running.url}/lip/v1/capabilities`, {
      headers: { authorization: `Bearer ${secret}` }
    })).status,
    close: async () => {
      await running.close();
      await platform.close();
    }
  };
}

const mint = (access: AccessControlService) =>
  access.createApiKey({ name: "POS", role: "integration" }, access.rootPrincipal());

postgresDescribe("API keys on Postgres", () => {
  it("accepts one key on many requests at once", async () => {
    const server = await openServer(`test-access-${randomUUID()}`);
    try {
      const { secret } = await mint(server.access);
      const statuses = await Promise.all(Array.from({ length: 20 }, () => server.status(secret)));
      expect(statuses).toEqual(Array.from({ length: 20 }, () => 200));
    } finally {
      await server.close();
    }
  });

  it("stays up when the database drops its connections, and accepts keys again", async () => {
    const application = `lip-test-${randomUUID()}`;
    const url = new URL(connectionString!);
    url.searchParams.set("application_name", application);
    const lines: string[] = [];
    const logged = vi.spyOn(console, "error").mockImplementation((line: string) => { lines.push(line); });
    const crashed: unknown[] = [];
    const note = (error: unknown) => { crashed.push(error); };
    const admin = new Client({ connectionString: connectionString! });
    await admin.connect();
    const tenantId = `test-access-${randomUUID()}`;
    const server = await openServer(tenantId, url.toString());
    process.prependListener("uncaughtException", note);
    try {
      const { secret } = await mint(server.access);
      expect(await server.status(secret)).toBe(200);
      // Terminate an idle pool connection so pg emits pool "error"; reconnect if a background save was dropped instead.
      await vi.waitFor(async () => {
        if (lines.length === 0) {
          const droppedIdle = await admin.query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1 AND state = 'idle'",
            [application]
          );
          if (!droppedIdle.rowCount) {
            await server.access.recordAudit(server.access.rootPrincipal(), "test.ping", "test").catch(() => undefined);
          }
        }
        expect(lines.length).toBeGreaterThan(0);
      }, { timeout: 3_000 });
      expect(await server.status(secret)).toBe(200);
      // Hold the access-control advisory lock so recordAudit blocks on an active checked-out client.
      await admin.query("BEGIN");
      let settled: Promise<PromiseSettledResult<void>[]> | undefined;
      try {
        await admin.query(
          "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))",
          [`lip:state:${tenantId}:access-control`]
        );
        const busy = Array.from({ length: 2 }, () => server.access.recordAudit(server.access.rootPrincipal(), "test.write", "test"));
        settled = Promise.allSettled(busy);
        await vi.waitFor(async () => {
          // Postgres caches pg_stat_activity for the lifetime of a transaction unless cleared.
          await admin.query("SELECT pg_stat_clear_snapshot()");
          const droppedBusy = await admin.query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1 AND state = 'active' AND wait_event_type = 'Lock'",
            [application]
          );
          expect(droppedBusy.rowCount).toBeGreaterThan(0);
        }, { timeout: 3_000 });
      } finally {
        await admin.query("ROLLBACK").catch(() => undefined);
      }
      const results = await settled!;
      expect(results.some((result) => result.status === "rejected")).toBe(true);
      expect(await server.status(secret)).toBe(200);
      expect(crashed).toEqual([]);
      const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      for (const event of events) {
        expect(Object.keys(event).sort()).toEqual(["code", "event"]);
        expect(event["event"]).toBe("postgres_connection_lost");
      }
      await server.access.createApiKey({ name: "after", role: "viewer" }, server.access.rootPrincipal());
    } finally {
      process.removeListener("uncaughtException", note);
      logged.mockRestore();
      await server.close();
      await admin.end();
    }
  }, 10_000);

  it("shares new and revoked keys between two servers on one database", async () => {
    const tenantId = `test-access-${randomUUID()}`;
    const first = await openServer(tenantId);
    const second = await openServer(tenantId);
    try {
      const { api_key, secret } = await mint(first.access);
      await expect.poll(() => second.status(secret), { timeout: 4_000 }).toBe(200);
      await Promise.all([
        first.access.revokeApiKey(api_key.key_id, first.access.rootPrincipal()),
        ...Array.from({ length: 10 }, () => second.status(secret))
      ]);
      expect(await first.status(secret)).toBe(401);
      await expect.poll(() => second.status(secret), { timeout: 4_000 }).toBe(401);
      await second.access.recordAudit(second.access.rootPrincipal(), "test.write", "test");
      expect(second.access.snapshot().api_keys[0]).toMatchObject({ active: false });
    } finally {
      await second.close();
      await first.close();
    }
  });
});
