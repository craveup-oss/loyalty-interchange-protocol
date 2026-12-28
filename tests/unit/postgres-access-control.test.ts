import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createPostgresProtocolPlatform,
  startReferenceServer,
  type AccessControlService
} from "@loyalty-interchange/server";
import { makeProgram } from "../fixtures.js";

const connectionString = process.env["LIP_TEST_POSTGRES_URL"];
const postgresDescribe = connectionString ? describe : describe.skip;

async function openServer(tenantId: string) {
  const platform = await createPostgresProtocolPlatform({
    connectionString: connectionString!, tenantId, seed: false, program: makeProgram()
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
