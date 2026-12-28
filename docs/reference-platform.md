# Reference platform

The OpenRegulars reference platform is a runnable implementation for development,
evaluation, and conformance work. It combines the protocol engine, durable local
storage, an HTTP server, seeded foodservice data, and a browser Admin.

It is deliberately not the protocol itself. Portable provider behavior remains
defined by the schemas, OpenAPI document, foodservice profile, and routes under
`/lip/v1`. The Admin API, SQLite layout, snapshots, and user interface are
non-normative implementation choices.

## Architecture

```text
apps/admin                         POS, kiosk, ordering, SDK
    |                                        |
    | /admin/api/v1                         | /lip/v1
    +----------------+-----------------------+
                     |
              packages/server
                     |
              packages/reference
                     |
              packages/storage
                 /       \
packages/storage-sqlite  packages/storage-postgres
```

- `packages/reference` owns deterministic loyalty behavior and exports a
  versioned state snapshot.
- `packages/storage` defines the small state-store contract without choosing a
  database.
- `packages/storage-sqlite` stores one current snapshot per key using SQLite,
  WAL mode, and an upsert transaction.
- `packages/storage-postgres` stores core engine entities in normalized,
  tenant-scoped tables and coordinates instances with advisory locks.
- `packages/server` exposes the normative HTTP binding and a separate,
  authenticated Admin API.
- `apps/admin` renders operational state without importing the engine or reading
  SQLite directly.

This separation lets another implementation replace SQLite, the Admin, or the
entire reference engine while continuing to expose the same OpenRegulars contract.

## Start and persistence

```sh
npm install
npm run quickstart
```

Quickstart builds the Admin, starts the server on `http://127.0.0.1:3210`, seeds
synthetic restaurant activity on first use, and writes `.lip/reference.db`.
Every successful mutation saves the new engine snapshot before the HTTP response
is returned.

The snapshot includes its format version and a fingerprint of the configured
program. Published program definitions, drafts, retained revisions, and a local
write audit trail are stored under a separate SQLite key. Startup reconciles a
compatible interrupted publish and rejects unknown or incompatible state
instead of silently applying the wrong earning or tier policy.

Useful controls:

```sh
npm run lip -- quickstart --database .lip/another.db
npm run lip -- quickstart --reset
npm run lip -- quickstart --reset --no-seed
```

Each SQLite database belongs to one running server. A second server on the same
database stops with an error instead of overwriting its guests. Stop the first
server, or choose another file with `--database`.

`--reset` is intentionally explicit. A normal process restart hydrates members,
balances, point lots, reservations, ledger entries, adjustments, and idempotency
records from the existing database.

## Admin boundary

Open `http://127.0.0.1:3210/admin/` and sign in with the configured Admin/API
key: the `--api-key` value for `npm start` and `npm run lip -- serve`, or
`LIP_API_KEY` for `npm run dev` and the container. The startup output shows the
key only when it is the local default, `lip-dev-key`. For any other key it says
where the key came from.
The same secret is used as the Bearer token for protocol API requests. The
server exchanges it for an eight-hour, HttpOnly,
`SameSite=Strict` session cookie. Admin data is served from
`/admin/api/v1/snapshot`; protocol clients do not need or use this route.

An Admin session ends eight hours after sign-in, and sooner if the API key that
opened it is revoked or expires. After a rotation it ends when the old key
does. Each request uses the role and locations that key has at that moment, and
a write is refused if the key stopped working while the request was still
arriving. Sessions are kept in memory, so restarting the server signs everyone
out.

If the server cannot read its users and keys, issued keys and the sessions they
opened keep working for 30 seconds. After that they get `503
access_unavailable` until the list can be read again. The key the server was
started with (`LIP_API_KEY`) is not in that list and keeps working.

The Configure view supports versioned points-program drafts, validation,
optimistic publish, retained revision history, and rollback. Compatible changes
to earn rates, tiers, expiration, eligibility, and rewards take effect live
without replacing member balances or immutable ledger history. Program ids cannot change. The currency and the points or stamps unit can change only before any guest has activity, or when publishing also removes the sample guests and any test orders made with them. Publishing refuses that as soon as one real guest exists. Writes use a double-submit CSRF
token tied to the local Admin session; Bearer-authenticated automation is also
supported.

The same view reads program-model capability metadata from the Admin snapshot
so operators can compare points, visits, wallet credit, paid membership, and
hybrid structures. All five models are runnable in the reference engine.
Hybrid programs accrue each configured unit independently, expose every member
balance, and reserve rewards against the reward's configured cost unit. A visit
or stamp card issues at most 100 rewards for one order, and anything earned
beyond that is kept and issued on the guest's next order. The Admin supports:

- Program health, issued and outstanding liability, and tier distribution
- Member search, balances, tier progress, and expiration buckets
- Immutable ledger search and operation filtering
- Earning policy, tier ladder, and reward-catalog inspection
- Program draft, validate, publish, discard, and rollback operations
- Local audit records for program writes
- Tenant-scoped users with fixed roles and permissions
- One-time API key issuance, expiration, revocation, and access audit history
- Program model planning for future configuration work
- Protocol, storage, and endpoint diagnostics

The shared development token is suitable for bootstrapping a local reference
environment. The runtime also supports persisted tenant-scoped users and hashed
API keys with role-based authorization, expiration, revocation, CSRF-protected
Admin writes, and audit records. Users and API keys optionally carry
`allowed_location_ids`, which scopes the location registry and the
per-location report to a franchisee's own locations. The Postgres protocol
runtime coordinates engine writes across instances, and the Admin extension
services persist on tenant-scoped Postgres state rows.

## Settings

Admin has a Settings page at the bottom of the sidebar. Its overview shows one
card per section with a status, and lists anything that needs fixing together
with the one thing to do about it. `/admin/?section=about` opens Settings on a
section.

The first section is About. It lists the OpenRegulars version, the server
address, the database kind and size, how sign-in is set up and the number of
guests, links to the setup guide, and shows whether usage reports are sent.
That last switch cannot be changed in Settings, because the server's
environment decides it.

About also checks for a newer version. **Check for updates daily** is on by
default: at most once a day, on a day when Admin is used, the server asks
GitHub for the latest release of `craveup-oss/openregulars`. The request
carries nothing about the owner or the install. On a new install it cannot run
until 24 hours after an owner or admin first opens Settings, so it can be
switched off before it has ever run. **Check for updates** asks straight away,
unless GitHub was asked less than a minute ago. When a newer version is out,
the sidebar says so until someone presses **Not now**. [Privacy and optional telemetry](telemetry.md#update-check) has
the exact request.

Settings are read with `GET /admin/api/v1/settings` and saved one section at a
time with `PUT /admin/api/v1/settings/<section>`. A section's buttons are
`POST /admin/api/v1/settings/<section>/<action>`. Reading needs an Admin
sign-in that covers the whole workspace. Changing also needs the owner or admin
role and the same CSRF token as other Admin writes; other roles see Settings
but cannot change it. People limited to some locations cannot open Settings.
When several servers share one database, a server can keep using older settings
until it reloads them, which happens when Settings is read or saved through
that server, or until it restarts.

### Saved passwords and keys

A section can save secrets, such as a provider's API key. A secret is encrypted
with AES-256-GCM before it is stored, under a key of its own, and is never sent
back to the browser. Admin shows only that it is saved and its last four
characters, and people who cannot change Settings see only that it is saved.

The key that protects saved secrets lives in one of two places:

- **`LIP_SECRET_KEY`**, when it is set. Use at least 32 random characters, for
  example the output of `openssl rand -base64 32`, generated once and kept with
  your other server secrets. Use a different key for each install. Postgres
  servers need it, because every server on
  the database must share one key. Without it Settings still works, but saving
  a secret is refused with a message that says why.
- **A key file next to the SQLite database**, otherwise. It is named after the
  database, for example `reference.db.secret-key` beside `reference.db`, and
  only the account that runs the server can read it. It is created the first
  time a secret is saved. Back it up together with the database.

If the key is lost or changed, the saved secrets can no longer be read. Guests,
points and the program are not affected. Settings shows which connections need
their password or key entered again. If the key file is still there but the
server cannot read it, Settings says so, and nothing can be saved until the
file or the permission to read it is restored, or `LIP_SECRET_KEY` is set.

### Google

Settings > Google connects the restaurant's own Gmail address. For now it can
send one thing: a test email from that address to itself, after showing the
exact email. It cannot email guests, and it never asks Google for permission to
read mail.

Each restaurant registers its own copy with Google. The section lists the
steps, starting from Google's quick setup for personal use, and shows the
redirect address to register: this server's address followed by
`/admin/api/v1/connect/google/callback`. On your own computer that works at
`http://127.0.0.1` as it is. Anywhere else, set
[`LIP_PUBLIC_URL`](#server-address-and-private-ai-addresses) first and open
Admin at that address. Until then the section says so and does not show an
address.

Only an owner or admin can connect, and the sign-in has to finish in the
browser tab that started it. When several servers share one database, it also
has to come back to the server it started on, like the Admin sign-in itself.
Saving a different client ID disconnects the address and cancels a sign-in that
is not finished yet. A test email is never sent a second time by itself, even
when Google did not say whether it went out, and each one counts against the
daily limit in the section.

### Server address and private AI addresses

Two settings belong to whoever runs the server, not to the owner in Admin. Both
are read once, when the server starts, and a value the server cannot read stops
it from starting with a message that names the variable.

- **`LIP_PUBLIC_URL`** is the address people outside reach this server at, for
  example `https://rewards.example.test`: the scheme and the host, with nothing
  after them. A Settings section that has to give another service an address to
  come back to uses it. The server never works this address out from a request,
  because a request can claim any address.
  Set your own `LIP_API_KEY` with it: the server does not start with a
  development key and a public address.
- **`LIP_AI_PRIVATE_ADDRESSES`** decides whether an AI provider may be reached
  at a private address, such as a model running on your own computer or
  network. A server on its own SQLite file allows it, because the people using
  that server also run it. Set it to `false` when you run such a server for
  other people, so that nobody can point it at your internal network. A server
  on Postgres does not allow it until you set `true`.

## Operational guards

The reference HTTP server enables a fixed-window, per-remote-client limit of
120 authenticated protocol requests per minute. CLI flags and container
environment variables can change the request count and window. Every limited
response carries `RateLimit-Limit`, `RateLimit-Remaining`, and
`RateLimit-Reset`; exhausted clients receive HTTP 429 and `Retry-After`.

The CLI and container also emit structured JSON request records with timestamp,
request id, method, normalized path, response status, duration, and response
size. API keys, authorization headers, and bodies are deliberately excluded.
Applications embedding `createReferenceServer` can provide a custom
`requestLogger` or disable rate limiting explicitly.

An authenticated `GET /metrics` endpoint exports low-cardinality request
counters and duration sums/counts in Prometheus text format. Unknown URLs and
Admin assets are normalized to bounded labels to avoid cardinality growth.

## Maintenance / write-freeze

The reference server can refuse `/lip/v1` writes while keeping reads and
`/health` available, for planned maintenance windows or coordinated
migrations. The flag is in-memory only; it is not persisted and resets to
unfrozen on restart unless set again at startup.

Start frozen from the CLI or container:

```sh
npm run lip -- serve --write-freeze
LIP_WRITE_FREEZE=true npm run lip -- serve
```

`--write-freeze` and `LIP_WRITE_FREEZE=true` (or `1`) are equivalent; either
is enough to start frozen.

Once running, an authenticated operator can toggle the flag at runtime
through the Admin API:

```sh
curl -X POST http://127.0.0.1:3210/admin/api/v1/maintenance \
  -H "Authorization: Bearer $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"write_frozen": true}'

curl http://127.0.0.1:3210/admin/api/v1/maintenance \
  -H "Authorization: Bearer $ADMIN_KEY"
```

The `GET` returns the current `{"write_frozen": boolean}` status. The `POST`
requires an authenticated Admin/API key and, for session-cookie callers, a
valid CSRF token, matching every other Admin write.

While frozen, any `/lip/v1` request classified as a protocol write (including
`evaluate`) receives `503 application/problem+json` with
`{"code": "write_frozen"}` and a `Retry-After` header. Reads stay available,
and `GET /health` reports the current state as `write_frozen` alongside the
existing status fields, so monitoring can detect maintenance windows without
calling the Admin API.

## Segments and reward campaigns

Campaign authoring remains a non-normative platform feature under
`/admin/api/v1`; it does not add campaign concepts to `/lip/v1`. Operators can
persist static member segments, target a catalog reward, run the campaign
manually, and inspect durable run summaries in Admin.

Platform API clients can also define dynamic segments over member status, tier,
available balance, and exact-match attributes. Campaigns with `starts_at` are
picked up by the embedded scheduler; `ends_at` prevents late issuance.

Reward cards can be added, edited, or removed as validated program-draft
changes before they are published. Publishing rejects removal of a reward that
still backs an active issued reward or a saved campaign.

The runner creates deterministic `{campaign_id}:{member_id}` issued reward ids,
so repeated runs skip members already targeted. Customer BFFs consume the
result through the portable issued-reward list and redemption operations.

## Paid membership

Membership plans are program configuration. The non-normative Admin API grants
or ends a member entitlement after an external billing system reports payment
state. Active plans can multiply earning and gate rewards through
`reward.metadata.membership_plan_ids`; expired memberships are lapsed by the
embedded scheduler. Billing and customer authentication remain outside OpenRegulars.

## Engagement integrations

The Admin API calculates member, balance, daily ledger, reward, and campaign
aggregates from engine state. CRM member exports are available as JSON or
formula-safe CSV and filter out members without marketing consent by default.

`POST /admin/api/v1/members/consent` with a `member_id` and `marketing` set to
`true` or `false` records a guest's yes or no on the customer profile and the
member record together. It never enrolls a guest. A closed account can be set to
`false`, but `true` returns `409`. An erased account always returns `409`. A
guest nobody has asked has the consent
source `not_asked`. Consent is checked again just before each marketing
delivery, and closed accounts get no marketing.

Persisted messaging jobs target existing static or dynamic segments. Marketing
deliveries enforce `member.attributes.marketing_consent`; transactional
deliveries are explicit. The bundled webhook adapter signs each message,
retains delivery attempts and errors, and retries with bounded exponential
backoff. Provider SDKs plug in through `MessagingConnectorAdapter` without
changing protocol routes. An adapter that knows a guest's address sends one
marketing copy per address, and none to an address whose holder said no (see
[messaging connectors](engagement.md#messaging-connectors)).

Nothing new is sent to an erased member, for either purpose. Deliveries that
were waiting are marked skipped with `member_erased`. A request already handed
to the connector when the erasure arrives completes and is recorded as
delivered, unless the adapter was still waiting to send it. Erasure removes what the job stored about them (see
[customer identity](customer-identity.md#deletion)). With more than one server
on one database, a server that has not restarted can still send to them.

## Extension path

SQLite adapters implement the synchronous `StateStore<T>` contract. PostgreSQL
uses `AsyncStateStore<T>`, normalized engine repositories, optimistic revisions,
transaction advisory locks, and scheduler leases. Neither storage choice
changes the protocol API. POS and ordering integrations should continue to
target `/lip/v1`; vendor-specific mappings belong in adapter packages and
conformance fixtures.

Admin modules and workflows should consume a versioned platform API rather than
engine internals. That keeps operational tooling replaceable and prevents local
product features from becoming accidental protocol requirements.
