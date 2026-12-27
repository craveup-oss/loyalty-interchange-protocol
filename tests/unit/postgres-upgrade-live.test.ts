import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertTenantIsolationEnforced,
  PostgresEngineRepository,
  PostgresMigrator,
  TENANT_RUNTIME_ROLE
} from "@loyalty-interchange/storage-postgres";

const postgresUrl = process.env.LIP_TEST_POSTGRES_URL;
const postgresDescribe = postgresUrl ? describe : describe.skip;

// 0.1.2 databases carry migration 1 only, often under a role that cannot create roles.
postgresDescribe("Postgres upgrade from 0.1.2", () => {
  const suffix = randomUUID().slice(0, 8);
  const owners = {
    blocked: `lip_blocked_${suffix}`,
    prepared: `lip_prepared_${suffix}`,
    guest: `lip_guest_${suffix}`,
    personal: `lip_personal_${suffix}`,
    hardened: `lip_hardened_${suffix}`,
    shared: `lip_shared_${suffix}`,
    empty: `lip_empty_${suffix}`
  };
  let admin: pg.Pool;

  async function inDatabase(database: string, sql: string): Promise<void> {
    const url = new URL(postgresUrl!);
    url.pathname = `/${database}`;
    const client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  }

  async function expectMigrationOneOnly(pool: pg.Pool): Promise<void> {
    const applied = await pool.query("SELECT version FROM lip_schema_migrations");
    expect(applied.rows).toEqual([{ version: 1 }]);
    const secured = await pool.query(
      "SELECT 1 FROM pg_class WHERE relname LIKE 'lip_%' AND relkind = 'r' AND relrowsecurity"
    );
    expect(secured.rowCount).toBe(0);
  }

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
    await admin.query(`GRANT ${TENANT_RUNTIME_ROLE} TO ${Object.values(owners)
      .filter((owner) => owner !== owners.blocked).join(", ")}`);
    await inDatabase(owners.guest, `
      ALTER SCHEMA public OWNER TO CURRENT_USER;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT USAGE, CREATE ON SCHEMA public TO ${owners.guest};
    `);
    await inDatabase(owners.personal, `CREATE SCHEMA AUTHORIZATION ${owners.personal}`);
    await inDatabase(owners.hardened, `
      ALTER DEFAULT PRIVILEGES FOR ROLE ${owners.hardened} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC
    `);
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
        `GRANT ${TENANT_RUNTIME_ROLE} TO ${owners.blocked}; ` +
        `GRANT USAGE ON SCHEMA public TO ${TENANT_RUNTIME_ROLE};`
      );
      await expectMigrationOneOnly(pool);
    } finally {
      await pool.end();
    }
  });

  it("stops before securing tables in a schema the runtime role cannot use", async () => {
    const pool = await openAs(owners.guest);
    try {
      await expect(new PostgresMigrator(pool).migrate()).rejects.toThrow(
        `GRANT USAGE ON SCHEMA public TO ${TENANT_RUNTIME_ROLE};`
      );
      await expectMigrationOneOnly(pool);

      await inDatabase(owners.guest, `GRANT USAGE ON SCHEMA public TO ${TENANT_RUNTIME_ROLE}`);
      await new PostgresMigrator(pool).migrate();
      expect(await assertTenantIsolationEnforced(pool)).toMatchObject({ enforced: true });
    } finally {
      await pool.end();
    }
  });

  it.each(["personal", "hardened"] as const)("upgrades and serves a %s schema setup", async (setup) => {
    const pool = await openAs(owners[setup]);
    try {
      await new PostgresMigrator(pool).migrate();
      expect(await assertTenantIsolationEnforced(pool)).toMatchObject({ enforced: true });
    } finally {
      await pool.end();
    }
  });

  it("never runs functions another database user added to the search path", async () => {
    const pool = await openAs(owners.shared);
    try {
      await inDatabase(owners.shared, `
        CREATE FUNCTION public.quote_ident(name) RETURNS text LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'hijacked quote_ident'; END $$;
        CREATE FUNCTION public.unnest(name[]) RETURNS SETOF name LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'hijacked unnest'; END $$;
        CREATE FUNCTION public.hashtextextended(text, integer) RETURNS bigint LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'hijacked hashtextextended'; END $$;
        CREATE FUNCTION public.format(text, text) RETURNS text LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'hijacked format'; END $$;
        CREATE FUNCTION public.format(text, name) RETURNS text LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'hijacked format'; END $$;
      `);
      await new PostgresMigrator(pool).migrate();
      expect(await assertTenantIsolationEnforced(pool)).toMatchObject({ enforced: true });
      const engine = new PostgresEngineRepository({ pool, tenantId: "t", programId: "p" });
      expect(await engine.withLease("job", () => "ran")).toEqual({ acquired: true, result: "ran" });
    } finally {
      await pool.end();
    }
  });

  it("lets several servers start on an empty database at the same time", async () => {
    const url = new URL(postgresUrl!);
    url.username = owners.empty;
    url.password = "test";
    url.pathname = `/${owners.empty}`;
    const pool = new pg.Pool({ connectionString: url.toString(), max: 8 });
    try {
      await Promise.all(Array.from({ length: 8 }, () => pool.query("SELECT pg_sleep(0.05)")));
      const starts = await Promise.allSettled(
        Array.from({ length: 8 }, () => new PostgresMigrator(pool).migrate())
      );
      expect(starts.filter((start) => start.status === "rejected")).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it("upgrades with a granted role and explains a grant that is later removed", async () => {
    const pool = await openAs(owners.prepared);
    try {
      await new PostgresMigrator(pool).migrate();
      expect(await assertTenantIsolationEnforced(pool)).toMatchObject({ enforced: true });
      const role = await pool.query("SELECT current_user AS name");
      expect(role.rows).toEqual([{ name: owners.prepared }]);
      const leftovers = await pool.query("SELECT 1 FROM lip_platform_state");
      expect(leftovers.rowCount).toBe(0);

      await admin.query(`REVOKE ${TENANT_RUNTIME_ROLE} FROM ${owners.prepared}`);
      await expect(new PostgresMigrator(pool).migrate()).rejects.toThrow(
        `GRANT ${TENANT_RUNTIME_ROLE} TO ${owners.prepared};`
      );
    } finally {
      await pool.end();
    }
  });
});
