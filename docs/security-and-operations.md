# Security and operations

This document describes the current controls and the checks still required for
a production deployment. It is not a certification or contractual SLA.

## Threat model and data boundaries

Protected assets include merchant/admin keys, Cloud operator keys, customer
identity links, loyalty balances, ledger history, program policy, webhook
secrets, and backups. Relevant threats include tenant crossover, key theft,
replay, duplicate financial mutation, forged webhook delivery, malicious
adapter payloads, unsafe restore, dependency compromise, and operator lockout.

Controls in the repository include tenant-scoped Postgres repositories,
role/location checks, hashed API keys, bounded key rotation overlap, explicit
idempotency conflicts, integer money, signed webhooks, checksummed migration
archives, authenticated-encryption for local Cloud credential files, private
file modes, atomic writes, and protected release evidence. Customer passwords,
refresh tokens, payment cards, and payment execution remain with their owning
providers.

## Recovery objectives

Proposed launch objectives, to be validated by production drills:

- control-plane RPO: 15 minutes; RTO: 4 hours;
- loyalty ledger RPO: 5 minutes with managed Postgres; RTO: 2 hours;
- local SQLite design-partner environments: backup-at-operation-boundary, RTO
  4 hours; not positioned as multi-region production.

The local provisioner quiesces a runtime, writes a checksummed encrypted backup
atomically, then resumes it in `finally`. Restore validates checksum, identifier
paths, credential authentication, and metadata binding before replacing files.
Postgres deployments must use provider-native backups and tested point-in-time
recovery; the local backup command intentionally refuses Postgres.

That paragraph describes the Cloud provisioner. A self-hosted SQLite install
uses the backups below, which are separate and are not encrypted.

## Backups of a self-hosted SQLite install

`lip backup now` copies the whole database while the server keeps running:
the program, the points ledger, guest profiles and consent, campaigns,
connections, webhooks, locations, users, and keys. `lip state export` is not a
backup. It writes only the program and the points ledger, for moving between
installs.

```bash
lip backup now --database /srv/openregulars/reference.db
lip backup list --database /srv/openregulars/reference.db
```

How a backup is made:

- The copy uses SQLite's own online backup, so it is one consistent moment even
  when guests are earning points during it.
- The copy is then opened and checked: SQLite's integrity check must pass and
  the OpenRegulars data table must be there. A copy that fails is deleted and
  the command fails. Only a copy that passed gets a backup name.
- Backups go in a `backups` folder beside the database, named
  `<database name>-backup-<date>-<time><offset from UTC>.db`, for example
  `reference-backup-2026-12-26-030000-0800.db`.
- The folder is created for its owner only (`0700`) and each file is readable
  by its owner only (`0600`). On Windows these modes do not apply; the files get
  the access rules of the folder they are in, so restrict that folder yourself.

What a backup does not protect against:

- **Backups sit on the same disk as the database.** They cover a bad change or
  a damaged database. They do not cover a lost disk, a stolen machine, or a
  deleted folder. Copy the `backups` folder to another machine or to storage
  you trust, on a schedule, and check that the copies arrive.
- **Backups are not encrypted.** A backup holds everything the database holds:
  guest names, emails, phone numbers, consent, and any secrets stored in the
  database, such as webhook signing secrets and connection settings. Guard a
  backup as you guard the database, wherever you copy it.
- **Stored secrets that are encrypted stay encrypted.** Where the install
  encrypts stored secrets with a key file kept outside the database, a backup
  holds only the encrypted form. The key is never put in a backup. Keep the key
  file somewhere other than with the backups. Restoring without it means
  entering each connection again.
- **Some settings are not in the database, so they are not in a backup:** the
  Admin/API key and anything else passed by environment variable or flag
  (`LIP_API_KEY`, rate limits), the `--program` file used on first start (the
  published program itself is in the database), `lip.config.json`, and the
  secrets key file. Keep those with your deployment configuration. A webhook
  set with `LIP_WEBHOOK_URL` and `LIP_WEBHOOK_SECRET` is the exception: once
  webhooks are saved in the database, its secret is stored there too, so treat
  it as part of every backup.

Next to the database you will also see `-wal` and `-shm` files, a `.lock` file,
and sometimes a `.server.json` file. The first two are SQLite's working files,
and `lip backup now` reads through them. Copying the `.db` file by hand while
the server runs can miss recent writes, so use the command. The other two hold
no loyalty data.

### Running it every night and keeping fewer copies

Run the command from the machine's scheduler, for example every night at 03:00:

```cron
0 3 * * * lip backup now --database /srv/openregulars/reference.db --keep-days 14
```

`--keep-days` removes backups older than that many days. An old backup is
removed only when a newer one that passed its check exists, so the newest good
backup is never removed, however old it is. Without `--keep-days` nothing is
removed. Two backups started at the same moment are safe: each writes its own
file. One SQLite database can have only one server at a time; a second server
refuses to start on it.

`lip backup list` marks a file as damaged when it has lost part of its length
since it was made. That is a quick check of the file's size, not a full check.
The full check runs again when you restore.

### Restoring

```bash
lip backup restore /srv/openregulars/backups/reference-backup-2026-12-26-030000-0800.db \
  --database /srv/openregulars/reference.db
```

Restoring replaces the whole database. **Anything earned or redeemed after the
backup was made is gone**, and guests erased after it are back. The command:

1. refuses while a server is running on the database, so stop the server first;
2. checks the backup file the same way a new backup is checked, and changes
   nothing if it fails;
3. keeps the current database as a `…-before-restore.db` backup in the
   `backups` folder, where `--keep-days` later removes it with the others;
4. replaces the database and removes the old database's working files.

If the current database cannot be copied, because it is damaged or the disk is
full, it is moved aside untouched as `<database>.replaced-<date>-<time>` and
the command prints that path. Nothing removes that file for you, and it still
holds guest details, so delete it once you no longer need it.

Run the restore as the same user that runs the server, so the server can open
the restored file. There is no restore in Admin, on purpose: replacing a points
ledger under a running program loses guests' points.

Erasing a guest does not reach into older backups. See
[Deletion](customer-identity.md#deletion) for what that means and what to do
after a restore.

### Postgres

OpenRegulars makes no backups of a Postgres database, and `lip backup` refuses
when `LIP_DATABASE_URL` is set. Use the database's own backups. See
[PostgreSQL storage](postgres.md#backups).

## Incident process

1. Triage severity and affected tenants without copying secrets into chat or issues.
2. Freeze writes when integrity is uncertain; preserve reads and evidence.
3. Revoke or rotate affected credentials and verify webhook consumers.
4. Reconcile ledger, idempotency, and source orders before reopening writes.
5. Notify affected parties under the applicable contract/law and maintain a timeline.
6. Publish a blameless post-incident record with corrective owners and dates.

## Proposed service objectives

Production Cloud targets are 99.9% monthly data-plane availability and 99.5%
control-plane availability, excluding documented maintenance. They are targets,
not attained or contracted claims. Measure availability from an external probe;
track mutation latency, error rate, webhook age, backup age, restore drills,
queue lag, and reconciliation discrepancies per tenant.

## Production-readiness checklist

- Dedicated secret manager/KMS and key-rotation drill; never keep the local
  base64 key in source control.
- Managed Postgres encryption, automated PITR, restore exercise, and tenant
  isolation test.
- OIDC operator auth, at least two platform admins, least-privilege org scope,
  and shared bootstrap key disabled.
- TLS, network boundary, rate limits, audit export, alerts, on-call ownership,
  runbooks, data retention/deletion policy, DPA, and incident contacts.
- Signed Stripe and OpenRegulars webhooks tested with replay/duplicate delivery.
- Release manifest, SBOM, dependency-risk review, image provenance, conformance,
  and rollback artifact recorded for the deployed commit.
