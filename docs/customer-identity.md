# Customer identity integration

OpenRegulars does not authenticate customers. Clerk, Auth0, or another
OIDC provider owns sign-up, sign-in, credentials, verification, recovery,
sessions, MFA, passkeys, social login, and account-security controls.

The optional `@loyalty-interchange/identity` package handles only the boundary
between an already-authenticated customer and loyalty:

1. validate the provider access token;
2. resolve `{tenant_id, issuer, subject}` to one stable customer id;
3. resolve that customer id to one program-scoped OpenRegulars `member_id`.

It does not expose `signUp`, `signIn`, `refresh`, or password APIs.

## BFF flow

Customer tokens terminate at the application BFF. They must never be sent to
`/lip/v1`, and the OpenRegulars merchant API key must never be sent to a browser or
mobile application.

```text
Expo or web app
  -> Clerk/Auth0 sign-in
  -> provider access token
  -> application BFF
       -> OidcTokenVerifier
       -> CustomerLoyaltyResolver
       -> OpenRegulars with server-side merchant key
```

The BFF chooses `tenantId` from trusted deployment or routing configuration.
It must not accept tenant scope from an untrusted JWT claim without separately
authorizing that claim.

## Token verification

```ts
import { OidcTokenVerifier } from "@loyalty-interchange/identity";

const verifier = new OidcTokenVerifier({
  issuer: process.env.CUSTOMER_OIDC_ISSUER!,
  audience: process.env.CUSTOMER_OIDC_AUDIENCE!,
  authorizedParties: ["https://app.example.com"]
});

const principal = await verifier.verifyAuthorization(
  request.headers.get("authorization") ?? undefined
);
```

The verifier checks signature, issuer, audience, expiration, allowed signing
algorithm, and subject. `authorizedParties` validates `azp` when a provider
uses it to identify the calling application. Email and phone claims are exposed
only when their corresponding verification claims are true by default.

Clerk and Auth0 both work through this OIDC contract. Provider SDKs remain the
preferred integration inside each application's UI; this package does not wrap
their customer-account APIs.

## Customer and member mapping

```ts
import {
  CustomerLoyaltyResolver,
  MemoryCustomerDirectoryRepository
} from "@loyalty-interchange/identity";
import { LipClient } from "@loyalty-interchange/sdk";

const lip = new LipClient({
  baseUrl: process.env.LIP_URL!,
  apiKey: process.env.LIP_API_KEY!
});

const resolver = new CustomerLoyaltyResolver({
  repository: new MemoryCustomerDirectoryRepository(),
  lip
});

const { customer, memberLink } = await resolver.resolve({
  tenantId: "demo-cafe",
  programId: "demo-rewards",
  principal
});
```

`MemoryCustomerDirectoryRepository` is for local development and contract
tests. Production applications implement `CustomerDirectoryRepository` in
their own transaction-safe database.

The OpenRegulars member identity contains only the stable internal customer id:

```json
{
  "type": "external",
  "issuer": "openregulars-customer",
  "value": "customer_..."
}
```

Existing links and stored identities stay unchanged. When a link is missing,
the resolver first looks up the previous issuer (`craveup-customer`) with the
same program and customer ID. It reuses an active member and only enrolls
under `openregulars-customer` after a successful lookup finds no match.
The resolver needs both member lookup and enrollment access. Keep
`source.system` unchanged during rollout so shared idempotency keys prevent
duplicate enrollments, and move all writers for a program together because
fallback lookup only checks `craveup-customer` from the new resolver.

Provider subjects, raw JWTs, email addresses, and phone numbers do not cross the
OpenRegulars transaction boundary. Linking a new Clerk/Auth0 identity therefore does not
change the customer id, member id, balances, or ledger history.

## Deletion

`deleteCustomer` / `markCustomerDeleted` creates a tombstone and prevents the
external identity from silently creating a new loyalty account. When the
resolver is constructed with `cancelMember` (or `cancelLipMember` against the
reference Admin API), each linked OpenRegulars member is closed so accruals and
redemptions fail while the immutable ledger remains.

Application privacy workflows should use the authenticated
`POST /admin/api/v1/members/erase` contract and reconcile through
`POST /admin/api/v1/members/inspect`. Erasure closes the member, removes every
external identity and member attribute, and retains only a pseudonymous
`loyalty_id` reference so balances and immutable ledger history remain
auditable. It also deletes the customer profile and consent record, clears
free-form properties on the member's events, and drops their enrollment event
from pending webhooks and webhook history. In message jobs, nothing new is sent
to the member after the erasure: deliveries that were waiting are marked skipped
with `member_erased`. A request already handed to the connector at that moment
completes and is recorded as delivered, unless the adapter was still waiting to
send it, and then it is skipped too. `inspect` reports `erased: true`
only after the connector has answered. The connector's error text and retry time
are removed from their deliveries, and a job whose only recipients were erased
loses its `content`. Later profile writes,
events, and memberships for that member return `409`; an import reports the row
as `member_not_active`. Members erased by
an earlier version are cleaned up at startup. The operation is idempotent and `inspect` reports `erased: true`
only when that exact minimized state is present.

If the request fails, send it again until `inspect` reports `erased: true`.

Some things stay. Events keep the `event_id`, `idempotency_key`, `source`, and
`type` you sent, so never put personal details in them. A message job keeps the
member id, the number of attempts, and whether and when a message was delivered.
It keeps its `content` when any other guest was a recipient, because those words
were written for the whole segment, and it always keeps its `idempotency_key`,
`template_id`, and `segment_id`. Segments and campaigns keep their names, the
member id in a fixed member list, and the member's outcome in past campaign
runs. So do not name a guest in a message for several guests, or in any of those
ids and names. SQLite can keep deleted text in unused parts of its file until
you run `VACUUM`.

If more than one server uses the same Postgres database, only the server that
handled the erasure stops sending. Another server that has not reloaded still
holds the enrollment event and the member's waiting messages, and can send to
the member, until it restarts. Restart the other servers after an erasure.

Backups made before an erasure keep that guest's details until they age out.
OpenRegulars does not rewrite old backups. If `lip backup now --keep-days 14`
runs every night, the guest is gone from the `backups` folder about 14 days
after the erasure. If it stops running, the newest good backup stays, and the
guest with it. A backup made after the erasure does not hold the details: each
backup is rebuilt as it is made, so deleted text left in unused parts of the
live file is not carried into it.

Three kinds of copy stay until you delete them: backups you moved elsewhere, a
`…-before-restore.db` backup until `--keep-days` removes it, and a database
that `lip backup restore` kept as `<database>.replaced-…`. The same holds for
Postgres backups, for as long as your provider keeps them.

Restoring a backup made before an erasure brings the guest back. Keep your own
list of erasure requests with their dates, outside OpenRegulars. After any
restore, erase again every guest on that list who was erased after the backup
was made, and check each with `inspect`.

The application remains responsible for:

- deleting or disabling the account at Clerk/Auth0;
- erasing PII in its own systems, webhook receivers, message providers, and
  backups;
- retaining legally required order and immutable loyalty ledger records;
- recording an auditable deletion workflow.

The identity package never calls provider account-management APIs.
