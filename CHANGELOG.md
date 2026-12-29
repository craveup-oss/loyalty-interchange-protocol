# Changelog

## Unreleased

## 0.4.3 - 2026-12-29

- **MCP (31 tools total, up from 20; 29 read-only, 2 draft writes):**
  - Add `lip_check_receipt_claim` and `lip_summarize_unlinked_orders` for
    read-only missed-purchase receipt claim validation (duplicate postings,
    cross-order reversals/adjustments, manual credits, timestamp window,
    channel, spend, and policy checks) and recent unlinked-order anomaly triage.
  - Add `lip_check_redemption_conflicts` and `lip_preview_in_store_token`
    (offline) to separate active and overdue online checkout holds from rewards
    ready for in-store scan and preview short-lived single-use token specs.
  - Add `lip_list_campaigns`, `lip_list_segments`, and `lip_preview_segment`
    for read-only campaign run counts (`BigInt` totals over the latest 100
    retained runs, with `holdout` inside `skipped`), safe segment rule
    summaries (`has_email`/`has_phone` presence flags and sanitized attribute
    keys), and consent-honoring audience previews.
  - Add `lip_plan_member_merge` and `lip_member_lifecycle_plan` for read-only
    merge rehearsals and suspend, reactivate, close, or erase checklists with
    data-retention warnings.
  - Add `lip_preview_referral_rules` (offline) and
    `lip_check_referral_eligibility` for exact-integer referral liability
    simulation and advocate/referee self-referral, status, order/ledger,
    consent, and shared-contact checks.
- **Snapshot parsing:** drop unparseable `reservations[].expires_at` values to
  `undefined` (treated fail-safe as live holds) and distinguish absent vs.
  malformed reward `available_from`/`available_until` values.
- **Docs & landing page:** add the `#mcp` section to `landing/index.html`, and
  update `README.md`, `packages/mcp/README.md`, `docs/using-lip-with-ai.md`,
  and `docs-site/guides/using-lip-with-ai.mdx` for all 31 MCP tools, key
  scopes, per-tool redaction disclosures, erasure retention limits, and known
  protocol/server gaps.

## 0.4.2 - 2026-12-29

- **MCP (20 tools total, up from 13):**
  - Add `lip_list_issued_rewards` and `lip_preview_gift_payload` for read-only
    issued-reward wallet inspection and local protocol payload previews
    (omits coupon/QR values, guest IDs, issued-reward IDs, and free-text
    cancellation reasons).
  - Add `lip_list_rewards` (read-only) and `lip_add_reward_draft` (write,
    hidden under `LIP_MCP_READ_ONLY=true`) with atomic `create_only` and
    `expected_draft_version` guards on `PUT /admin/api/v1/program/rewards`.
  - Add `lip_order_ledger` and `lip_explain_order` for read-only ledger
    debugging (including linked adjustments/reversals across orders) and
    earning/reward eligibility estimates.
  - Add `lip_check_account_conflicts` for read-only duplicate-account checks
    using normalized US/international phone matching, email matching, and weak
    first-name signals without merging accounts or leaking raw contact details.
- **Docs & site:** refresh the README and landing page (with live GitHub stars
  counter and telemetry disclosure), and update `docs/using-lip-with-ai.md`,
  `docs-site/guides/using-lip-with-ai.mdx`, and `packages/mcp/README.md` with
  the 20-tool table, role matrix, and privacy disclosures.
- **CI & tests:** print failed tests from `vitest-report.json` on JSON-suite
  failure, stabilize `tests/unit/postgres-access-control.test.ts` with
  advisory-lock blocking and `pg_stat_clear_snapshot()`, and relax the
  3,000-profile conflict linearity bound to 500 ms for V8 coverage runs.

## 0.4.1 - 2026-12-28

- **Security:** make `attachEnvironment` conditional on allowed statuses
  atomically in both Memory and Postgres so delayed validation cannot overwrite
  a suspended environment (`409 environment_not_attachable`).
- **Security:** store wallet OAuth pending state in an AES-256-GCM sealed
  `HttpOnly` cookie, removing the 1,000-slot lockout DoS and proxy IP
  collisions; malformed cookies now return `400 invalid_oauth_state`.
- **Security:** verify `backup_id` starts with `${environmentId}-` and stays
  inside the backup directory before restoring.
- Link GitHub Security Advisories for private vulnerability reporting in
  `SECURITY.md`.
- Change `LIP_CUSTOMER_IDENTITY_ISSUER` from `"craveup-customer"` to
  `"openregulars-customer"` (and export `LEGACY_LIP_CUSTOMER_IDENTITY_ISSUER`
  as `"craveup-customer"`). Existing links and stored identities stay
  unchanged; when a link is missing, `CustomerLoyaltyResolver` looks up the
  legacy issuer before enrolling, so it needs read/lookup access as well as
  enrollment access. Direct callers using `LIP_CUSTOMER_IDENTITY_ISSUER` with
  `members.lookup` must check both issuers. During rollout, keep
  `source.system` unchanged so idempotency keys match, and move all writers
  for a program together because fallback only runs from new to old. See
  `docs/customer-identity.md`.
- **A default or sample key from the documentation now works only on your own
  computer.** This covers `lip-dev-key`, `lip-local-compose-key-change-me` and
  the placeholders in the guides. The server does not start with one when it
  listens on a network address such as `0.0.0.0`, uses Postgres, or has a
  public `LIP_PUBLIC_URL`. A Docker setup of your own that uses the Compose
  sample key on `0.0.0.0` stops starting until you set `LIP_API_KEY` to a long
  random value.
- `docker compose up` still works without setup. The Compose file now passes
  `LIP_PUBLISHED_ON_LOOPBACK=true`, which allows its sample key because the
  port is published only on `127.0.0.1`. If you keep your own copy of the file,
  set your own key. See [docs/deployment.md](docs/deployment.md).
- While a default or sample key is in use, a request to any address but
  `localhost`, `127.0.0.1` or `[::1]`, or through a proxy, gets `403
  development_key_local_only`, health checks included. This includes
  `host.docker.internal` and container names.
- **Compose no longer gives Cloud a default `LIP_CLOUD_API_KEY`.** Set your own
  before `docker compose --profile cloud up`. Cloud does not start with a
  sample key unless `LIP_CLOUD_HOST` is a loopback address and no public
  address is set.
- **Users and API keys limited to certain locations are now refused on every
  Admin route that covers all locations, on `/metrics` and on all of
  `/lip/v1`.** Use a key without a location limit for a till or an ordering
  integration. A limited caller can change only users and keys within its own
  locations.
- An Admin session now ends when the API key that opened it is revoked or
  expires, follows that key's current role and locations, and ends after eight
  hours on the server too.
- API keys keep working when many requests arrive at once on Postgres. Servers
  on one database see each other's new and revoked keys within about two
  seconds. A key's last-used time is now saved at most once a minute.
- When the server cannot read its users and keys for more than 30 seconds,
  issued keys and their sessions get `503 access_unavailable` until it can.
  `LIP_API_KEY` keeps working.
- A change to users or keys that the database does not confirm within five
  seconds gets `503 access_change_unconfirmed`. It may or may not have been
  saved, so check the list and try again. This matters most when you revoke a
  key.
- Fix the server and Cloud stopping when Postgres dropped a connection, for
  example during a restart. They log `postgres_connection_lost` and connect
  again.
- Admin's list of users and keys now shows what another server on the same
  database changed.
- A change to users or keys is refused if the caller lost access on another
  server in the meantime, and a write is refused if its key stopped working
  while the request was still arriving.
- A request with an address the server cannot read now gets a 400 answer, in
  the server, Cloud and the guest wallet.
- Keep every balance inside the range that can be stored and read back exactly,
  up to 9,007,199,254,740,991 either way. An adjustment, accrual or order
  correction past it is answered with 422 and changes nothing. Credits also
  leave room for redeemed points, so a redemption can always be reversed. A
  refund that would push the balance below the range is answered with 422 and
  changes nothing, and available balance always stays exact (`amount - reserved`).
  `lip state import` and `lip state export` refuse amounts outside the range,
  now or once points expire, and expiring balances below zero.
- A visit or stamp card issues at most 100 rewards for one order. Anything
  earned beyond that is kept and issued on the guest's next order.
- Fix stamps credited with an expiry date being taken off the balance a second
  time when they expired after a reward had already used them. This applies to
  rewards issued after the upgrade. Balances that were already reduced this way
  are not corrected.
- **Messaging connectors now follow the webhook destination rules:** public
  HTTPS only, no redirects, checked on save and before each delivery. A saved
  connector on `http://` or a private address stays listed, but its deliveries
  fail with a message saying why. For a receiver on your own computer, set
  `LIP_ALLOW_PRIVATE_WEBHOOK_NETWORKS=true`. Use that only for local work.
- Changing a messaging connector's URL needs a new secret.
- A messaging connector whose URL is no longer allowed can be switched off as it
  is. Messages queued for a switched-off connector wait until it is on again and
  no longer hold up other jobs.
- Webhooks and messaging connectors connect only to the addresses that were
  checked. Looking the name up counts towards the delivery timeout, requests
  name OpenRegulars as the user agent, and IPv6 addresses that carry a private
  IPv4 address are refused.
- `lip serve`, `lip mock`, `lip quickstart` and `npm start` read `LIP_API_KEY` when
  `--api-key` is not given. If `LIP_API_KEY` is already set, they now use it
  instead of the default key. Prefer it for a key of your own: npm prints the
  command it runs, options included.
- The startup output shows the Admin/API key only when it is the local default,
  `lip-dev-key`. For any other key it says whether it came from `--api-key` or
  `LIP_API_KEY`. With Docker, `docker compose logs lip` no longer shows the key.
- Add Settings > AI provider: choose where drafts are written (a local model,
  LM Studio, an OpenAI-compatible server, Anthropic or Mistral), pick a model
  from the service's own list, save the API key, test the connection, set how
  it writes, cap requests each month and see usage by month. "Try it" writes
  one sample for a made-up guest. A side card says where data goes for the
  choice on screen. AI stays off until it is switched on. See
  `docs/ai-drafting.md`.
- Fix the draft check mistaking dates and opening hours for phone numbers, "9 or 10%
  off" for an unknown amount, and a reward whose name contains another
  reward's name.
- Add Settings to Admin, at the bottom of the sidebar. It shows a card per
  section, lists anything that needs fixing with the one thing to do about it,
  and opens on a section from a link such as `/admin/?section=about`. Every
  change saves on its own.
- Add Settings > About: the OpenRegulars version, the server address, the
  database kind and size, how sign-in is set up, the number of guests, and
  whether usage reports are sent. The sidebar footer shows the version.
- **OpenRegulars now checks for a newer version once a day, on by default.** On
  a day when Admin is used, the server asks GitHub for the latest release and
  sends nothing about the owner or the install. A new install cannot make this
  request until 24 hours after an owner or admin first opens Settings, and it
  never asks within 20 hours of the last attempt. Switch
  it off with "Check for updates daily" in Settings > About.
  [docs/telemetry.md](docs/telemetry.md#update-check) has the exact request.
  Telemetry itself stays off by default.
- Add `LIP_UPDATE_CHECK=false` for whoever runs the server to turn update
  checks off entirely: no daily check, no check from the button, no notice.
- Add `GET /admin/api/v1/settings` and `PUT /admin/api/v1/settings/<section>`.
  Only an owner or admin of the whole workspace can change settings; other
  roles see them read-only, without the last characters of saved secrets.
  Every answer carries the `revision` it was read at, and a save that keeps
  losing to another server answers 409 `settings_conflict`.
- Add `LIP_PUBLIC_URL` and `LIP_AI_PRIVATE_ADDRESSES` for whoever runs the
  server: the address people outside reach it at, and whether an AI provider
  may be reached at a private address. A server on its own SQLite file
  allows private addresses; set `LIP_AI_PRIVATE_ADDRESSES=false` when you run
  it for other people. A server on Postgres needs `true` to allow them. See
  [docs/reference-platform.md](docs/reference-platform.md#server-address-and-private-ai-addresses).
- Fix Settings in a tab left open across a backup restore: later saves showed
  the old switch position until the page was loaded again.
- Settings can store provider passwords and keys encrypted. The key is
  `LIP_SECRET_KEY`, or a `.secret-key` file created beside a SQLite database.
  Postgres servers need `LIP_SECRET_KEY`. Back the key up: without it, saved
  connections must be entered again.
- Add Settings > Google: the steps to register with Google, connect and
  disconnect the restaurant's own Gmail address, and send a test email from it
  to itself. Emailing guests from it is not available yet. Away from your own
  computer it needs `LIP_PUBLIC_URL`.
- Add a server library for sending email through the owner's own Gmail account
  (`packages/server/src/google/`): connect with Google, send one plain-text
  email per guest on the existing connector path so the consent checks are
  reused, an unsubscribe link, a daily limit, and a guard against sending the
  same message twice. Settings > Google uses it only for connecting and for a
  test email; it is not registered as a way to email guests. No request goes to
  Google until an owner connects an account.
  Messaging adapters can now declare `requiresSecret: false`.
- Messaging adapters now receive `recheck()`, `recipients`, and `queued_at`, so
  one that waits before sending can stop when the guest opts out, is erased, or
  changes address in the meantime. An adapter that implements `addressFor` sends
  one marketing copy per address, and none to an address whose holder said no.
- Fix a messaging connector being changed to a type that needs a secret without
  having one, after which every delivery failed.
- Add an AI drafting library to the server package, for five providers: a local
  model (Ollama or a llama.cpp server), LM Studio, any OpenAI-compatible
  service, Anthropic, and Mistral. No model is chosen in advance. A guest
  message draft sends only a guest's first name, visit count, days since their
  last visit and reward, and can be in the owner's language. A check in code
  refuses a draft only for what code can decide in any language: an unfilled
  blank, a link or email address the owner did not give, a number or amount
  written in digits that is in neither those facts nor the owner's own note,
  and another reward's name. Numbers are compared by value, the owner is told
  which of these it was, and [what the check misses](docs/ai-drafting.md) is
  written down. It cannot tell whether a draft makes a
  promise in words, so every draft comes with the same sentence telling the
  owner to read it before sending, and with a list of offer-like phrases a
  short English word list noticed. An empty list means nothing either way. The
  switch for promising nothing beyond the facts changes what the model is
  asked, not the check. Each request is counted against the monthly limit
  before it is sent. Nothing is described as staying on the owner's network,
  and an Ollama model with "cloud" in its name is named as leaving it. A daily
  note for Home is written from three totals and nothing about any guest.
  Nothing in Admin uses the library yet, and it sends nothing until an owner
  switches it on.
- Ask an AI assistant about your guests. The MCP server adds three read-only
  tools that use the same rules as Admin: `lip_guests_worth_a_look`, `lip_guest`,
  and `lip_week_summary`. Results give a first name, visit facts, reward progress
  and the marketing answer, and call a guest by a reference that lasts one
  session, never by their ID. Email address, phone number and birth date stay
  out unless you set `LIP_MCP_SHARE_CONTACT_DETAILS=true`.
- Add `LIP_MCP_READ_ONLY=true` to hide every MCP tool that writes, and document
  which key role to give an assistant. `@loyalty-interchange/mcp` also exports
  `connectionHelp`, with setup for Claude Code, Claude Desktop and Cursor, and
  `assistantStatus`.

## 0.4.0 - 2026-12-27

### Upgrade from 0.3

- **Copy your database first.** The first start changes stored data and cannot
  be undone. Stop the server, then copy the SQLite file (`.lip/reference.db`
  unless you chose another path) and any `-wal` file beside it. On Postgres, use
  the database's own backup. That copy still holds guests you erased, so delete
  it once the upgrade works.
- **To go back to 0.3.2:** stop every server. On SQLite, delete the database's
  `-wal` and `-shm` files, even if your copy has none, and put the copied files
  back. On Postgres, restore the backup you made. Then start 0.3.2. Anything
  earned, redeemed or changed since the copy is lost, including marketing
  opt-outs. Guests erased since are back, so erase them again. A waiting message
  can be sent twice.
- **Some guests who agreed to marketing may become a no.** Earlier versions
  stored an unanswered question as a no. Where records disagree, a no wins. Check
  Members, and record a yes again only for guests who really agreed.
- **Some guests who said yes start to receive marketing.** Earlier versions could
  store a yes in the profile without passing it to message connectors. Where
  nothing contradicts it, that yes now counts.
- **Guests erased by earlier versions are cleaned up at the first start.** Their
  leftover profile, webhook copies and message details are removed.
- **More than one server on one database:** stop them all, start one on 0.4.0,
  wait until it is running, then start the others. Starting them together can
  stop some with a state conflict; start those again. After erasing a guest,
  restart the other servers.
- **Integrations:** writing an erased guest's profile, events or memberships
  now returns `409`. An import still returns `201`; its job reports the failed
  row as `member_not_active`.

### Changes

- Add full backups for SQLite installs: `lip backup now` copies the whole
  database while the server runs, rebuilds the copy so erased text is not
  carried along, and checks it before keeping it; `lip backup list` shows what
  exists; and `lip backup restore <file>` replaces a stopped server's database
  after asking you to confirm (`--yes` for scripts) and keeping the current
  one. Backups are unencrypted, owner-only files beside the database, on the
  same disk, until you copy them elsewhere. Postgres installs use the
  database's own backups.
- Redesign Admin Home, Members, and Marketing around what an owner does next:
  who is close to a reward, who stopped coming, who agreed to emails, and
  whether past rewards worked. Marketing drafts the message and sends nothing.
- Record a guest's marketing yes or no from Members, or with
  `POST /admin/api/v1/members/consent`.
- Fix marketing consent changes for existing guests not reaching message
  connectors and the member export. Records that already disagree are settled at
  startup, and a no wins. **Some guests who agreed at checkout or opted in later
  may become a no**, because earlier versions stored an unanswered question as a
  no. Existing refusals keep their source and date. Marketing messages are also skipped if the guest opts
  out before their own message goes out, and closed accounts get no marketing.
- Profiles created without a consent answer now have the source `not_asked`, and
  no longer write `marketing_consent: false` to the member record.
- Home no longer shows tier counts or the points-expiring panel, and campaign
  rows no longer show their holdout percentage or attribution window. Each
  guest's tier and expiring balances are still in Members.
- Fix member erasure leaving the customer profile, event properties, and webhook
  copies of the enrollment in storage. Startup also cleans up members erased by
  earlier versions, which cannot be undone. Profile writes, events, and
  memberships for an erased member now return `409`, and an import reports the
  row as `member_not_active`.
- Fix member erasure leaving message jobs untouched. A transactional message
  that was waiting for an erased member was still sent; now nothing new is sent
  after the erasure, and waiting deliveries are marked skipped with
  `member_erased`. A request already handed to the connector completes and is
  recorded as delivered. Erasure also removes connector error text from their
  deliveries and the `content` of a job that had no other recipient. Startup
  cleans up members erased by earlier versions. `members/inspect` reports
  `erased: true` only once this is saved and no message to them is still going
  out. With more than one server on one database, restart the others.
- Show the OpenRegulars name in the Admin browser tab, sidebar, setup guide, and
  sign-in screen.

## 0.3.2 - 2026-12-26

- Publish packages through npm trusted publishing instead of a stored token.
  Nothing else changes in the packages.

## 0.3.1 - 2026-12-26

- Fix `npx @loyalty-interchange/mcp` and the `lip-mcp` command exiting without
  starting the MCP server.

## 0.3.0 - 2026-12-26

### Upgrade from 0.1.2

- **Update apps before the server.** The server now returns `location_id` on
  ledger entries and reservations. The 0.1.2 SDK rejects unknown fields, so it
  reports an error even though the points were posted or held. The 0.3.0 SDK
  works with a 0.1.2 server.
- **Postgres:** back up first and follow
  [Upgrade from 0.1.2](docs/postgres.md#upgrade-from-012). The database user needs permission to create a
  role, or an administrator must create it. Going back needs one SQL step.
  Pooled URLs, the default API key, and short API keys are refused.
- **Webhooks:** private and local network addresses are refused unless
  `LIP_ALLOW_PRIVATE_WEBHOOK_NETWORKS=true`. Use that only for local work.
- **SQLite:** existing databases open unchanged. `LIP_RESET=true` now clears
  SQLite data too, so remove it before upgrading.

### Changes

- Fix `npm install && npm start` failing on a fresh clone.
- Open Admin in the browser on `npm start`, sign in to local workspaces
  automatically, and use the next free port when 3210 is taken.
- Add a first-run setup guide with a simulated test order and guest CSV import.
- Add forms for program rules and rewards, and a plain-language draft review.
- Add MCP tools to preview and draft programs. Publishing stays with a person.
- Rename the project from Loyalty Interchange Protocol (LIP) to OpenRegulars.
  Commands, `/lip/v1`, `LIP_*` settings, and package names stay the same.
- Move the repository to `craveup-oss/openregulars` and the browser walkthrough
  to <https://craveup-oss.github.io/openregulars/>.
- Rewrite the README around screenshots of the real product, and move server
  options to `docs/running-lip.md`.
- Add `AGENTS.md` and a guide for comparing it with a current loyalty setup.
- Allow a program to change currency or unit while no guest has activity.
- Refuse to open a SQLite database that another server is using, so two servers
  cannot overwrite each other's guests.
- Add a Square order adapter.
- Add customer data, segment, and campaign tools, including guest erasure.
- Add optional usage reporting. It is off by default and sends nothing until an
  operator enables it and sets an address.
- Enforce tenant isolation inside Postgres. A failed upgrade now rolls back
  completely and says what the database administrator needs to run.
- Stop each server start from rewriting saved Postgres settings, which made other
  servers fail to start or save.
- Fix a Postgres migration error when several servers start on an empty database
  at once. On a new or just-upgraded database, let the first server finish
  starting before adding more, because first-time setup can still conflict.
- Call Postgres built-in functions by their full name, so another database user
  cannot substitute their own version.
- Block webhook delivery to private, local, and reserved network addresses.
- Update dependencies to clear every known moderate, high, and critical `npm audit` finding.
  The MCP server now uses Zod 4.
- Check the npm token during release dry runs, and let an interrupted publish
  resume without republishing packages.
- First npm release since 0.1.2. It also carries everything listed under 0.2.0,
  which was tagged on GitHub but never published to npm.

## 0.2.0 - 2026-08-15

- Add executable points, visit/stamp, wallet-credit, paid-membership, and hybrid
  programs; versioned program draft/publish/rollback; reward wallets,
  engagement jobs, location scope, funding reports, and the expanded Admin.
- Add normalized tenant-scoped Postgres storage, multi-instance mutation locks,
  scheduler leases, Cloud provisioning/attachment, OIDC and operator auth,
  credential rotation, managed-customer contracts, usage control, and release
  evidence with SBOM, provenance, audit, conformance, and immutable manifests.
- Add `@loyalty-interchange/adapter-kit`, a foodservice edge-case fixture corpus,
  and a runnable server-side ordering BFF.
- Add checksummed member/balance import planning and reconciliation commands.
- Encrypt local Cloud credentials with AES-256-GCM and add atomic local
  suspend, resume, backup, and restore operations.
- Add signed Stripe subscription webhooks and authenticated managed-customer
  HTTP routes outside the normative `/lip/v1` boundary.
- Add a browser-only lifecycle walkthrough, launch/SEO assets, community
  governance, design-partner materials, and explicit product/security metrics.
- Standardize source, CI, and release verification on Node 22.

## 0.1.2 - 2026-07-19

- Add a server-side write-freeze / maintenance switch: freeze all `/lip/v1`
  writes during a cutover window while reads and `/health` stay available.
  Frozen writes return a stable `503 write_frozen` (RFC 9457) with a
  `Retry-After` header. Set it at startup (`lip serve --write-freeze` /
  `LIP_WRITE_FREEZE`) or at runtime via the admin
  `POST /admin/api/v1/maintenance` endpoint; `GET /health` now reports
  `write_frozen`.
- Add `lip cloud-verify`: run doctor and conformance (plus optional member
  expectations) against a deployed Cloud/staging LIP host to gate a cutover.

## 0.1.1 - 2026-07-18

- Fix idempotent replay: a retry that reuses the idempotency key with a
  regenerated `request_id`/`occurred_at` now returns the original result
  (echoing the retry's `request_id`) instead of a false `409` or an SDK
  validation error. Entries stored before this release still match a pinned
  replay (dual-check).

## 0.1.0 - 2026-07-18

- Initial LIP core and foodservice profile.
- TypeScript schema package and deterministic reference engine.
- HTTP reference server and conformance suite.
- Program, tier, reward, account-summary, and cursor-based ledger read models.
- Generated and idiomatic TypeScript clients for the account experience operations.
- Configurable earning policies for minimum spend, channels, exclusions, and rounding.
- Annual tier qualification windows, tier multipliers, and original-rate refund attribution.
- Earned-date point lots with FIFO consumption, reversal restoration, expiring
  balance buckets, and source-linked expiration ledger entries.
- Versioned reference-engine snapshots with program-fingerprint validation.
- Pluggable state-store contract and a durable SQLite implementation.
- Seeded foodservice reference platform with restart-safe local and Docker state.
- Authenticated read-only Admin API and responsive Admin application for program,
  member, tier, expiration, ledger, and developer inspection.
