# PostgreSQL production storage

The OpenRegulars reference server supports a normalized PostgreSQL engine store in addition
to the default SQLite sandbox.

## Start the Postgres profile

```bash
docker compose --profile postgres up --build
```

The SQLite runtime remains on port `3210`. The Postgres-backed runtime is
available on port `3211` by default. Set `LIP_POSTGRES_PORT` to change it.

To use an existing database:

```bash
export LIP_API_KEY="$(openssl rand -hex 32)"
LIP_DATABASE_URL=postgres://user:password@host:5432/loyalty \
LIP_TENANT_ID=demo-cafe \
npm run serve
```

The runtime validates PostgreSQL URLs before constructing a pool. Because
`withLease()` holds session-scoped advisory locks, managed and standalone
Postgres runtimes must use a direct endpoint. Neon `-pooler` hostnames and
URLs carrying `pgbouncer=true` are rejected without echoing credentials.
Transaction pooling remains unsupported until a separately reviewed lease
design passes concurrency and failover conformance.

Set `LIP_SECRET_KEY` as well before saving a provider password or key in Admin
Settings. Postgres servers keep no key file, so without it those secrets cannot
be saved. See [Saved passwords and keys](reference-platform.md#saved-passwords-and-keys).

Startup applies numbered migrations from
`@loyalty-interchange/storage-postgres`, which is available on npm.
`LIP_RESET=true` explicitly deletes the selected tenant/program engine state
before seeding.

## Upgrade from 0.1.2

Back up the database and stop every 0.1.2 server. Start one 0.3 server, let it
finish starting, then start the others. The first start adds
row-level security and a database role named `lip_tenant_runtime`. The upgrade
runs in one transaction, so if it fails, 0.1.2 still starts on the same
database.

If the database user cannot create that role, or the role cannot use the schema,
startup stops with instructions. An administrator runs this in the loyalty database,
replacing `your_database_user` and, if needed, `public`. Skip the first line if
the role already exists:

```sql
CREATE ROLE lip_tenant_runtime NOLOGIN NOBYPASSRLS;
GRANT lip_tenant_runtime TO your_database_user;
GRANT USAGE ON SCHEMA public TO lip_tenant_runtime;
```

Postgres mode also refuses pooled URLs, the default and sample keys in this
documentation, and short API keys.

### Go back to 0.1.2

0.1.2 cannot write while row-level security is on. Stop every 0.3 server and
run this as the database user that owns the tables:

```sql
DO $$
DECLARE
  scoped_table TEXT;
BEGIN
  FOR scoped_table IN
    SELECT tablename FROM pg_policies
    WHERE schemaname = current_schema() AND policyname = 'lip_tenant_isolation'
  LOOP
    EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', scoped_table);
    EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', scoped_table);
  END LOOP;
  DELETE FROM lip_schema_migrations WHERE version IN (2, 3);
END
$$;
```

This removes database-level tenant isolation until 0.3 starts again and
restores it.

## Data model

Core engine state is split into tenant-scoped tables for:

- members and identity indexes
- account balances
- redemption reservations
- immutable ledger entries
- expiring balance lots and lot consumption
- idempotency records
- order accrual and adjustment indexes
- issued rewards

Every table includes `tenant_id` and `program_id` in its key. JSONB payloads
preserve forward-compatible protocol fields while indexed columns keep common
operator and reconciliation queries relational.

## Multi-instance behavior

On a new or just-upgraded database, start one server and let it finish first.
First-time setup can stop the others with a state conflict. If that happens,
start them again.

Each protocol request:

1. checks out one database client;
2. starts a transaction;
3. obtains a tenant/program advisory transaction lock;
4. reloads the latest engine revision;
5. performs the operation;
6. replaces all normalized rows atomically and advances the revision;
7. commits before returning the HTTP response.

This prevents lost updates across server instances. Webhook events generated
inside the operation are buffered and released only after commit.

`PostgresEngineRepository.withLease()` exposes session advisory leases for
single-run schedulers and background jobs. `PostgresJsonStateStore` provides
optimistic revisions for tenant-scoped extension state.

The bundled Admin in Postgres mode now runs the complete service suite —
program publishing, campaign scheduling, memberships, engagement, access
directory, the location registry, and durable webhook journals — against
tenant-scoped `PostgresJsonStateStore` rows sharing one pool. Engine-mutating
admin operations (membership grants, campaign runs, program publishes) run
inside `executeEngineOperation`, so they commit through the same transactional
revision flow as protocol traffic. Admin queries and reporting are
location-aware and fail closed: users and API keys created with
`allowed_location_ids` see only their own locations in the registry and in
`/admin/api/v1/reports/locations` (which aggregates accrued balances, order
counts, and reservation outcomes per `location_id` from the location-stamped
ledger, plus an `unattributed_present` flag telling scoped callers that data
exists outside their view), and they are **denied** (403
`location_scoped_forbidden`) on tenant-wide admin reads such as
`/admin/api/v1/snapshot`, `/analytics`, and `/exports/members`.
They are also denied on every other Admin route that is not limited to their
locations, whatever the method, on `/metrics` and on all of `/lip/v1`. They can
create, change, rotate or revoke only users and keys limited to locations
within their own.
Location-filtered variants of those tenant-wide views are follow-up work.

Users and API keys are shared between servers on one database. A key made or
revoked on one server is seen by the others within about two seconds, or up to
30 seconds if they cannot read the database. A change to users or keys is
checked against the latest saved list, so a caller who has since lost access
cannot make it.

A change to users or keys that the database does not confirm within five
seconds gets `503 access_change_unconfirmed`. It may or may not have been
saved, so check the list and try again. This matters most when you revoke a
key.

When Postgres drops a connection, for example during a restart, the server
keeps running, logs `postgres_connection_lost` and connects again.

`GET /admin/api/v1/reports/locations` is served from a **lock-free read
path**: the platform loads the last committed engine state and hydrates a
throwaway engine (`readEngineSnapshot`), so report polling never takes the
tenant advisory lock and never queues behind accruals or redemptions.
Staleness contract: a report may lag in-flight mutations by one revision, and
expiry side effects computed during a read (e.g. lapsed reservations) are
counted in the report but not persisted until the next real write commits.

> [!IMPORTANT]
> **Run at most one platform instance per tenant.** The engine repository is
> multi-instance-safe, and so are users and keys. The other Admin extension
> services cache state with per-process revisions (a concurrent writer surfaces
> as `StateRevisionConflictError`) and the webhook journals persist
> last-writer-wins snapshots under a single-dispatcher assumption. Multi-
> instance Admin/webhook serving needs per-delivery revisioned rows or a
> `withLease`-guarded singleton dispatcher — tracked as follow-up work.

The managed Render blueprint enforces this with two independent services,
separate Neon databases/roles, attached environment-specific disks, and
`numInstances: 1`. See
[`docs/runbooks/managed-environment-release.md`](runbooks/managed-environment-release.md).

## Backups

OpenRegulars does not back up a Postgres database, and it has no restore for
one. `lip backup now`, `list`, and `restore` work on a SQLite file only. When
`LIP_DATABASE_URL` is set they refuse, unless you name a SQLite file with
`--database`.

The database's own backups are the right tool:

- turn on your provider's automated backups and point-in-time recovery, or
  schedule `pg_dump` yourself if you run Postgres;
- restore into a separate database from time to time, and start a server
  against it, to prove the backups work;
- stop every OpenRegulars server before you restore over a live database.
  Anything earned or redeemed after the restore point is gone.

A backup taken before a guest was erased still holds that guest. See
[Deletion](customer-identity.md#deletion).

## Integration test

The default suite does not require a database. To run the live adapter test:

```bash
LIP_TEST_POSTGRES_URL=postgres://user:password@localhost:5432/loyalty \
npx vitest run tests/unit/postgres-storage.test.ts
```
