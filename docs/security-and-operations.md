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
  when guests are earning points during it, and it includes writes that have
  not yet left SQLite's `-wal` working file.
- The copy is then rebuilt, so text that was replaced or erased before the
  backup is not carried along in unused parts of the file.
- The copy is then opened and checked: SQLite's integrity check must pass and
  it must hold OpenRegulars data. A copy that fails is deleted and the command
  fails. Only a copy that passed gets a backup name. An empty database is not
  backed up.
- Backups go in a `backups` folder beside the database, named
  `<database file name>-backup-<date>-<time><offset from UTC>.db`, for example
  `reference.db-backup-2026-12-26-030000-0800.db`. The full file name is used,
  so `store.db` and `store.sqlite` in one folder never share backups.
- The folder is created for its owner only (`0700`) and each file is created
  readable by its owner only (`0600`) before anything is written to it. A
  folder that already exists keeps the access you gave it. On Windows these
  modes do not apply; the files get the access rules of the folder they are in,
  so restrict that folder yourself.

When a backup fails, the command says why in plain words (the disk is full,
the folder may not be written to, another program has the file open, the
database is damaged) and then prints the underlying message as a technical
detail.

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

### Limits: disk space and time

- **Free space.** While a backup is being made it can need free space of up
  to three times the database's size: once for the copy, and up to twice that
  again while SQLite rebuilds the copy, part of it in the system's temporary
  folder. The finished backup is about the size of the database.
- **Time.** The command runs in its own process, so the server keeps answering
  while it works. On a development laptop with a solid-state disk, a 100 MB
  database took about one second and a 400 MB database three to five seconds.
- **The work does not pause for other work.** The rebuild and the check each
  run in one piece, and so does the copy once another program writes during
  it. Measured inside a single process, that process did nothing else for 0.5
  to 1.6 seconds at 100 MB and for 2.2 to 4.6 seconds at 400 MB. The full
  check that runs before old backups are cleared out is the same kind of work.
  Today backups are made by the command, in its own process, so the server is
  not held up.

### Running it every night and keeping fewer copies

Run the command from the machine's scheduler, for example every night at 03:00:

```cron
0 3 * * * lip backup now --database /srv/openregulars/reference.db --keep-days 14
```

`--keep-days` removes backups older than that many days. An old backup is
removed only when a newer one exists that passes the full check again at that
moment, so the newest good backup is never removed, however old it is. Without
`--keep-days` nothing is removed. If the clean-up fails after the backup was
made, the command says the backup is safe and reports the clean-up separately.
The clean-up also removes unfinished files, more than a day old, that an
interrupted backup or restore left behind.

Two backups started at the same moment are safe: each writes its own file. One
SQLite database can have only one server at a time; a second server refuses to
start on it.

`lip backup list` marks a file as incomplete when it has lost part of its
length since it was made. That is a quick look at the file's size, not a check
of what is in it. The full check runs when old backups are cleared out and
again when you restore.

### Restoring

```bash
lip backup restore /srv/openregulars/backups/reference.db-backup-2026-12-26-030000-0800.db \
  --database /srv/openregulars/reference.db
```

Restoring replaces the whole database. **Anything earned or redeemed after the
backup was made is gone**, and guests erased after it are back.

**A restore also undoes every opt-out made since the backup, and can send a
message twice.** A guest who said no to marketing after the backup counts as a
yes again. A message still waiting when the backup was made is waiting again,
even if it went out since. The server sends waiting messages soon after it
starts, so before you restore:

- Write down everyone whose marketing answer is no. Take the list from Members
  while the current database still opens. It does not show when they said no.
- Turn off anything that starts campaigns, and stop your message provider or
  webhook receiver from accepting messages until you have checked.
  A message they refuse is tried five times, then marked failed and not sent
  again.
- After the restore, record each no again, erase again anyone erased since, and
  look for waiting messages before you let messages through.

Before it asks you anything, and before it creates anything, the command
refuses when:

- a server is running on the database, so stop the server first;
- the file you name is the database itself, under any spelling of its path;
- the file is not an OpenRegulars database, holds no data, or is damaged;
- the file has a `-wal` or `-journal` file beside it that cannot be its own. A
  finished backup keeps no such file, and SQLite would read one into the
  restore, so the command names the file and stops. Move it away if it does
  not belong there;
- there is no database at the path, which usually means a mistyped
  `--database` or the wrong folder. To start a new database from a backup on
  purpose, add `--new-database`. The folder must already exist.

The command then shows the database it will replace and when the backup was
made, says what will be lost, and waits for you to type `restore`. Anything
else changes nothing. In a script, add `--yes`; without a terminal and without
`--yes` the command refuses.

After that it:

1. reads the backup through SQLite into a new file beside the database, and
   checks it the same way a new backup is checked. A live database copied with
   its own `-wal` file, such as one set aside by an earlier restore, is read
   with it, so it restores with its newest writes;
2. takes the database for itself, and refuses if a server has started or any
   other program has the database open;
3. keeps the current database, with its newest writes, as a
   `…-before-restore.db` backup in the `backups` folder, where `--keep-days`
   later removes it with the others;
4. moves any `-wal`, `-shm` or `-journal` file still beside the database's path
   to `<database>.replaced-<date>-<time>-wal` and so on, and prints where. This
   happens whether or not a database was there. SQLite reads such a file into
   whatever database it finds beside it, so none is left where the restored
   database could read it, and none is deleted;
5. puts the new file in place in one step.

After a restore the database is exactly what the backup held. At every point
the database at its path is whole: it is the old one until the last step and
the restored one after it. If the command is interrupted, run it again. A
restore that fails after step 2 leaves the database's `.lock` file in place;
that empty file is never removed, because a server may already have opened it.

If the current database cannot be read, because it is damaged or has an
unfinished change, it stays at its path until the last step and is then kept
under a second name, `<database>.replaced-<date>-<time>`, with its side files
beside it. The command prints that path. Nothing removes those files for you,
and they still hold guest details, so delete them once you no longer need
them.

Run the restore as the same user that runs the server, so the server can open
the restored file. A file with a `-wal` file beside it must be in a folder that
user can write to. There is no restore in Admin, on purpose: replacing a points
ledger under a running program loses guests' points.

Erasing a guest does not reach into older backups. See
[Deletion](customer-identity.md#deletion) for what that means and what to do
after a restore.

### Postgres

OpenRegulars makes no backups of a Postgres database. When `LIP_DATABASE_URL`
is set, `lip backup` refuses unless you name a SQLite file with `--database`.
Use the database's own backups. See [PostgreSQL storage](postgres.md#backups).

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
