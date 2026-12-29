# Privacy and optional telemetry

The self-hosted runtime performs no telemetry network request by default.
`LIP_TELEMETRY_ENABLED` defaults to `false`, and enabling it also requires an
explicit `LIP_TELEMETRY_ENDPOINT`. Settings > About shows whether usage reports
are on; because the server's environment decides it, the switch there cannot be
changed.

Checking for a newer version is a separate request with its own switch. It is
on by default and described under [Update check](#update-check).

## Exact heartbeat

At most once per 24 hours per persistent installation, the runtime can send:

```json
{
  "schema": "lip.self_host.heartbeat.v1",
  "installation_id": "pseudonymous-random-uuid",
  "sent_at": "2026-08-27T12:00:00.000Z",
  "runtime": { "node_major": 22, "storage_driver": "sqlite" },
  "features": ["admin", "campaigns", "customer-data", "platform-api", "wallet-bff"]
}
```

The payload contains no customer, member, order, location, hostname, URL,
credential, request, error, or free-form value. Delivery uses a three-second
timeout, follows no redirects, retries zero times, and accepts only HTTPS
endpoints (HTTP is allowed for loopback tests). A successful send updates the
timestamp in the same SQLite or tenant-scoped Postgres state store.

Enable it only after reviewing the endpoint operator's privacy and retention
policy:

```bash
export LIP_TELEMETRY_ENABLED=true
export LIP_TELEMETRY_ENDPOINT=https://telemetry.example.test/v1/heartbeat
npm run dev
```

## Update check

This is not telemetry: it tells nobody anything about the install. Unlike
telemetry it is on by default, so it is described here in full.

**The request.** The server sends
`GET https://api.github.com/repos/craveup-oss/openregulars/releases/latest`
and sets two headers itself, `accept: application/vnd.github+json` and
`user-agent: openregulars-update-check`. Node.js adds the ones it sends with
every request: `host`, `connection`, `accept-encoding`, `accept-language: *`
and `sec-fetch-mode: cors`. None of them describes the install. The request has
no body, no query, no cookie, no install identifier and no version number, and
nothing about the restaurant, its guests or the server. As with any request,
GitHub sees the IP address it came from and the time. The whole exchange,
answer included, is given five seconds. At most 64 KB of the answer is read.
The request follows no redirects and is not retried.

**When it is sent.**

- When someone presses **Check for updates** in Settings > About. A press
  within a minute of the last attempt sends nothing, and presses made while a
  request is on its way share that one request.
- Automatically, while **Check for updates daily** is on: at most once per UTC
  day, never within 20 hours of the last attempt (automatic or from the
  button), and only when Admin's data is loaded, which happens when someone
  opens or refreshes Admin or a tool such as the MCP server reads the Admin
  API. The server does not check at startup or on a timer. A failed attempt
  counts as an attempt. If the server's clock is set back, the automatic check
  waits until the clock has passed the time of the last attempt.

**A new install.** The daily switch starts on. The automatic check still
cannot run until an owner or admin has opened Settings, and then not until 24
hours after that first visit, so it can be switched off before it has ever
run. An install where no owner or admin opens Settings never makes the
automatic request.

**Switching it off.** Turn off **Check for updates daily** in Settings >
About. The button keeps working when pressed.

**Turning it off for the whole server.** Whoever runs the server can set
`LIP_UPDATE_CHECK=false`. The server then never sends this request: not daily,
and not from the button, which is refused. No newer-version notice is shown,
and About shows the switch as off and fixed. The owner's own choice is kept, so
removing the variable restores it. Any value other than `true` or `false` stops
the server at startup with a message.

**What is kept.** The latest version number, the time of that check, and a link
to that version's release notes, built from the version number rather than
taken from GitHub's answer. They are used to say that a newer version is out,
in About and in a sidebar notice with **Not now**. Two more times are kept to
decide when the next request may go out: when GitHub was last asked, and when
an owner or admin first opened Settings. All of it is stored with the other
settings.

## Landing analytics

To display the live GitHub star count in the header, the landing page sends one
unauthenticated request on load:
`GET https://api.github.com/repos/craveup-oss/openregulars` with
`credentials: "omit"` and `referrerPolicy: "no-referrer"`. It sends no cookies,
identifiers, or customer data; as with any cross-origin browser request, GitHub
sees the visitor's IP address, the time, the site's origin, and standard browser
headers such as user agent and language. If the request fails or is blocked, the
badge stays hidden.

The static landing page also ships with an empty PostHog project token, so it
loads no analytics script by default. If a maintainer adds a public project
token, the integration forces cookieless mode, creates no person profiles,
disables autocapture, page views, session recording, exceptions, performance,
heatmaps, surveys, and remote flags, and accepts only the documented funnel
event names. A `before_send` allowlist removes all properties except a known
walkthrough step.

Do not add form capture, identification, replay, free-form properties, customer
data, or credentials to either telemetry path, and do not add anything to the
update check request.
