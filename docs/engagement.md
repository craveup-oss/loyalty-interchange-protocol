# Analytics, CRM export, and messaging

The reference Admin API includes non-normative engagement tools built on the
portable member, ledger, reservation, issued-reward, and campaign models.

## Analytics

`GET /admin/api/v1/analytics` returns:

- active and marketing-consented member counts
- outstanding and reserved balances by loyalty unit
- daily earned, redeemed, and expired amounts by unit
- reservation outcomes by reward
- campaign run, targeting, and issuance totals

These aggregates are calculated from current engine state and do not alter OpenRegulars
protocol routes.

## CRM member export

`GET /admin/api/v1/exports/members` returns CSV by default. Add `format=json`
for JSON. Exports include member status, join date, tier, email, phone, consent,
and available balances.

Unconsented members are excluded by default. An authenticated operator can add
`include_unconsented=true` for an operational export. CSV values that begin
with spreadsheet formula characters are escaped to prevent formula injection.

## Marketing consent

`POST /admin/api/v1/members/consent` with `{"member_id": "...", "marketing": false}`
records a guest's yes or no. It updates the customer profile and the member
record together, so audiences, messages, and exports agree. It never enrolls a
guest. A closed account can be set to `false`, but `true` returns `409`. An
erased account always returns `409`. Admin has
the same control on each open account under **Members**.

A guest nobody has asked has `consent.source` set to `not_asked`. If an older
database holds two different answers, they are settled at startup and a no wins.
A profile that already said no keeps its source and date. A profile whose yes
became a no has `consent.source` set to `settled`. Treat it as a real no unless
you know otherwise.
`marketing_consent` inside free-form `attributes` is ignored on platform writes
and CSV imports.

## Messaging connectors

The bundled `webhook` adapter sends one signed JSON message per eligible
segment member. Connector secrets are write-only in Admin snapshots.

Headers:

```text
X-LIP-Message-Id: message_...
X-LIP-Message-Timestamp: 2026-07-16T...
X-LIP-Message-Signature: v1=<HMAC-SHA256>
```

The signature input is `<timestamp>.<raw-body>`.

A connector URL follows the same rules as a
[webhook destination](webhook-delivery.md#enabling-delivery): public
HTTPS, no credentials or fragment, no private or reserved address, and no
redirects. It is checked when you save it and again before each delivery. A
saved connector whose URL is not allowed stays listed, and its deliveries fail
with `Connector URL is not allowed`. To use a receiver on your own computer
during development, start the server with
`LIP_ALLOW_PRIVATE_WEBHOOK_NETWORKS=true`. That one switch covers webhooks and
messaging connectors. Do not set it on a networked deployment. OpenRegulars
Cloud does not offer it.

Changing a connector's URL needs a new secret in the same request. Other edits
keep the saved one.

Message jobs require an idempotency key, connector, segment, template id,
content object, and purpose. Marketing jobs skip members unless
`member.attributes.marketing_consent === true`; transactional jobs do not use
marketing consent. Consent is checked again just before each delivery, so a
guest who opts out after a job is queued, or while it is running, is skipped.
Closed accounts get no marketing. An adapter that waits before it sends asks
again right before the message leaves. Delivery state, attempts, bounded exponential
backoff, and the most recent error are persisted across restarts.

Nothing new is sent to an erased member, for either purpose. Deliveries that
were waiting are marked skipped with `member_erased`. A request already handed
to the connector when the erasure arrives completes and is recorded as
delivered, unless the adapter was still waiting to send it. [Erasure](customer-identity.md#deletion) removes what the job stored
about them. With more than one server on one database, a server that has not
restarted can still send to them.

Custom providers implement `MessagingConnectorAdapter` and are registered when
constructing `EngagementService`. This keeps provider-specific SDKs and
credentials out of the protocol and reference engine. Besides the message,
`deliver` receives:

- `recheck()`: returns the guest as they are now, or throws `DeliveryStopped`
  when the message must not go to them any more. An adapter that queues, waits
  or retries calls it immediately before the message leaves and lets the error
  pass. The job then records why, and it does not count as an attempt.
- `recipients`: how many guests the job goes to, without skipped ones.
- `queued_at`: when the job was queued.

An adapter can also implement `addressFor(member)`. Marketing jobs then send one
copy per address, ignoring letter case, and skip the other guests with
`address_already_in_job`. A guest who shares an address with someone who said no
to marketing is skipped with `address_opted_out`. Someone who was never asked
does not count as a no. Versions before consent sources were recorded stored an
unanswered question as a no, and those records do count. The bundled webhook
adapter does not implement `addressFor`: its receiver decides where a message
goes.

An adapter whose credential is its own connection sets `requiresSecret: false`.
Changing a connector to a type that needs a secret is refused until it has one.
