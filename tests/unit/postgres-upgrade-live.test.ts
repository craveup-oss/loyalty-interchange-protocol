import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertTenantIsolationEnforced,
  PostgresMigrator,
  TENANT_RUNTIME_ROLE
} from "@loyalty-interchange/storage-postgres";

const postgresUrl = process.env.LIP_TEST_POSTGRES_URL;
const postgresDescribe = postgresUrl ? describe : describe.skip;

// 0.1.2 databases carry migration 1 only, often under a role that cannot create roles.
postgresDescribe("Postgres upgrade from 0.1.2", () => {
  const suffix = randomUUID().slice(0, 8);
  const owners = { blocked: `lip_blocked_${suffix}`, prepared: `lip_prepared_${suffix}` };
  let admin: pg.Pool;

  async function openAs(owner: string): Promise<pg.Pool> {
    const url = new URL(postgresUrl!);
    url.username = owner;
    url.password = "test";
    url.pathname = `/${owner}`;
    const pool = new pg.Pool({ connectionString: url.toString(), max: 2 });
    await pool.query(`
      CREATE TABLE lip_schema_migrations (
        version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await pool.query(await readFile(
      new URL("../../packages/storage-postgres/migrations/001_normalized_engine.sql", import.meta.url), "utf8"
    ));
    await pool.query("INSERT INTO lip_schema_migrations (version, name) VALUES (1, 'normalized_engine')");
    return pool;
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: postgresUrl!, max: 1 });
    await admin.query(`
      DO $$ BEGIN CREATE ROLE ${TENANT_RUNTIME_ROLE} NOLOGIN NOBYPASSRLS;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$
    `);
    for (const owner of Object.values(owners)) {
      await admin.query(`CREATE ROLE ${owner} LOGIN PASSWORD 'test'`);
      await admin.query(`CREATE DATABASE ${owner} OWNER ${owner}`);
    }
    await admin.query(`GRANT ${TENANT_RUNTIME_ROLE} TO ${owners.prepared}`);
  });

  afterAll(async () => {
    for (const owner of Object.values(owners)) {
      await admin.query(`DROP DATABASE IF EXISTS ${owner} WITH (FORCE)`);
      await admin.query(`DROP ROLE IF EXISTS ${owner}`);
    }
    await admin.end();
  });

  it("leaves the database on migration 1 when the runtime role is unavailable", async () => {
    const pool = await openAs(owners.blocked);
    try {
      await expect(new PostgresMigrator(pool).migrate()).rejects.toThrow(
        /database administrator.*CREATE ROLE lip_tenant_runtime.*GRANT lip_tenant_runtime TO/su
      );
      const applied = await pool.query("SELECT version FROM lip_schema_migrations");
      expect(applied.rows).toEqual([{ version: 1 }]);
      const secured = await pool.query(
        "SELECT 1 FROM pg_class WHERE relname LIKE 'lip_%' AND relkind = 'r' AND relrowsecurity"
      );
      expect(secured.rowCount).toBe(0);
    } finally {
      await pool.end();
    }
  });

  it("upgrades without role privileges once an administrator grants the runtime role", async () => {
    const pool = await openAs(owners.prepared);
    try {
      await new PostgresMigrator(pool).migrate();
      expect(await assertTenantIsolationEnforced(pool)).toMatchObject({ enforced: true });
      const role = await pool.query("SELECT current_user AS name");
      expect(role.rows).toEqual([{ name: owners.prepared }]);
    } finally {
      await pool.end();
    }
  });
});
