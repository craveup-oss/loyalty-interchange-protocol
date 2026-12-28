# Run and configure OpenRegulars

Addresses, server options, Docker settings, and the repository layout. To install
OpenRegulars for the first time, start with [Getting started](getting-started.md).

## Local addresses

The local server exposes:

- Admin dashboard: `http://127.0.0.1:3210/admin/`
- Protocol API: `http://127.0.0.1:3210/lip/v1`
- Customer engagement API: `http://127.0.0.1:3210/platform/v1`
- Synthetic guest wallet: `http://127.0.0.1:3230/`
- Health: `http://127.0.0.1:3210/health`
- Prometheus metrics: `http://127.0.0.1:3210/metrics` (Bearer auth required)
- Discovery: `http://127.0.0.1:3210/.well-known/lip`

## Start only the API and Admin

Use this when you only need the reference API and Admin app:

```bash
npm run lip -- serve
```

Useful options:

```bash
npm run lip -- serve --reset
npm run lip -- serve --reset --no-seed
npm run lip -- serve --database .lip/another.db
npm run lip -- serve --port 4010 --api-key local-dev-key
npm run lip -- serve --program ./my-program.json
npm run lip -- serve --rate-limit 300 --rate-window-ms 60000
npm run lip -- serve --no-structured-logs
```

`--program` bootstraps an empty database with your own JSON program definition
(same shape as `ProgramDefinition` in `packages/reference/src/config.ts`).
Afterward, use the Admin Configure view to edit, validate, publish, or roll back
persisted revisions without restarting. Demo member seeding is skipped when a
custom program is loaded.

## Docker and environment settings

The default Compose services run the reference server and Admin dashboard on
port `3210`, start the synthetic guest wallet on `3230`, and store SQLite state
in the named `lip-data` volume. Configure
runtime values with environment variables:

```bash
export LIP_API_KEY="$(openssl rand -hex 32)"
export LIP_PORT=3210
export LIP_SEED_DEMO=true
export LIP_RATE_LIMIT_REQUESTS=120
export LIP_RATE_LIMIT_WINDOW_MS=60000
export LIP_STRUCTURED_LOGS=true
export LIP_TELEMETRY_ENABLED=false
docker compose up --build
```

For the Postgres-backed profile, run `docker compose --profile postgres up
--build`; its API defaults to port `3211`. See
[PostgreSQL production storage](postgres.md).

To run the managed-service control-plane foundation on port `3220`, set a
`LIP_CLOUD_API_KEY` of at least 16 characters and run `docker compose --profile
cloud up --build`. See [Cloud control plane](cloud.md).

Moving a self-hosted program to another OpenRegulars host? Follow
[MIGRATION.md](../MIGRATION.md). The migration archive preserves members,
balances, immutable ledger history, open reservations, and idempotency records.

Authenticated protocol requests are limited per remote client. Responses
include `RateLimit-*` headers and return RFC 9457 problem details with HTTP 429
when exhausted. The CLI and container emit one JSON `http_request` record per
response without logging API keys or request bodies. The authenticated
`/metrics` endpoint exports request counts and duration summaries in Prometheus
text format.

> [!NOTE]
> The Postgres protocol runtime coordinates engine mutations across instances,
> and the full Admin service suite runs on tenant-scoped Postgres stores.
> Multi-location deployments get a per-tenant location registry, Admin
> users/API keys scoped with `allowed_location_ids`, and per-location
> reporting at `/admin/api/v1/reports/locations`. Location-scoped principals
> fail closed: every tenant-wide Admin route, `/metrics` and all of `/lip/v1`
> return 403 for them — location-filtered variants of the snapshot, analytics
> and member exports are follow-up work. Franchise funding-share settlement math is not
> implemented yet.

## Project structure

```text
|-- apps/
|   |-- admin/              # Browser Admin dashboard
|   |-- cloud/              # Managed Cloud control plane and management API
|   `-- wallet/             # Reference guest wallet OIDC/PKCE BFF
|-- docs/                   # Developer guides and API documentation
|-- examples/
|   `-- typescript/         # Runnable SDK lifecycle examples
|-- packages/
|   |-- adapter-kit/        # Ordering adapter contract and certification report
|   |-- cli/                # CLI: serve, quickstart, validation, doctor, conformance
|   |-- identity/           # External OIDC validation and customer/member mapping
|   |-- protocol/           # TypeScript types, schemas, validation, protocol contracts
|   |-- reference/          # Deterministic loyalty engine and Admin snapshot model
|   |-- sdk/                # Domain SDK and generated low-level OpenAPI client
|   |-- server/             # Reference HTTP server and non-normative Admin API
|   |-- storage/            # Storage adapter interface
|   |-- storage-postgres/   # Normalized Postgres adapter, migrations, locks, leases
|   `-- storage-sqlite/     # Durable SQLite adapter for local and single-node use
|-- scripts/                # Spec, SDK, examples, and package verification scripts
|-- spec/                   # Normative prose, OpenAPI, generated schemas, and examples
`-- tests/                  # Unit, integration, and black-box conformance tests
```

## Tech stack

- **Language:** TypeScript on Node.js 22+
- **Frontend:** React, Vite, Tailwind CSS, lucide-react
- **API:** Node HTTP server with OpenAPI 3.1 contract
- **Cloud:** Separate Node management API with PostgreSQL control-plane state
- **Validation:** JSON Schema Draft 2020-12 via TypeBox
- **SDK:** Handwritten domain client plus generated low-level OpenAPI client
- **Storage:** SQLite sandbox or normalized, tenant-scoped PostgreSQL
- **Testing:** Vitest and black-box HTTP conformance tests
- **Packaging:** npm workspaces under `@loyalty-interchange/*` plus Docker;
  verify the registry and release record before assuming a workspace is public

## Common commands

```bash
npm start             # Start the local sandbox and Admin dashboard
npm run serve         # Same sandbox path with the public command name
npm run lip -- doctor # Check discovery, health, auth, and capabilities
npm run lip -- test   # Run baseline HTTP conformance checks
npm run lip -- schemas                 # List supported JSON schemas
npm run lip -- validate spec/examples/paid-order.json --schema FoodserviceOrder
npm run example:sdk   # Run the full TypeScript SDK lifecycle
npm run example:bff   # Run the server-side ordering BFF example
npm run wallet:dev    # Run the reference guest wallet
npm run typecheck     # Type-check all packages and Admin app
npm test              # Run the full test suite
npm run build         # Build TypeScript packages and Admin assets
npm run generate      # Regenerate schemas, OpenAPI, and SDK client
npm run verify        # Full local verification pipeline
```
