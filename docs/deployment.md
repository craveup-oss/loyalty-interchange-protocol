# Self-hosted deployment

The default deployment path is a one-command local evaluation:

```bash
docker compose up --build
```

It starts the API and Admin on port `3210`, a visibly synthetic guest wallet on
`3230`, and durable SQLite state in `lip-data`. This is an evaluation profile,
not a production security posture: replace the development API key, disable
demo seeding, disable wallet demo mode, and configure real identity before any
customer traffic.

Published ports bind to host loopback by default. The known local-only Compose
key is `lip-local-compose-key-change-me`; replace it even for development if the
host is shared, and never expose that key or the evaluation profile on a network.

A default or sample key from this documentation works only on your own
computer. The server does not start with one when it listens on a network
address such as `HOST=0.0.0.0`, when it uses Postgres, or when `LIP_PUBLIC_URL`
is another address. While one is in use, the server answers only at
`localhost`, `127.0.0.1` or `[::1]`, and not through a proxy; anything else
gets `403 development_key_local_only`, health checks included. To use any other
address, set `LIP_API_KEY` to a long random value, for example from `openssl
rand -hex 32`.

The Compose file is the one exception. Its services listen on `0.0.0.0` inside
a container while the port is published only on `127.0.0.1`, so it sets
`LIP_PUBLISHED_ON_LOOPBACK=true`, which allows the Compose sample key and no
other. If you change `ports` to a public address and keep both the sample key
and that setting, anyone who can reach the port can use the key. The server
cannot detect this. Set `LIP_API_KEY` before you change `ports`.

A proxy or tunnel that changes `Host` to `localhost` and adds no forwarding
header such as `X-Forwarded-For` cannot be detected either. Set your own key
before you put one in front.

## Production checklist

1. Use Node 22 and a pinned image digest built from a reviewed commit.
2. Use a strong secret manager for API, webhook, OIDC, database, and encryption
   credentials. Never put them in Compose files, Git history, build arguments,
   screenshots, or support tickets.
3. Run the Postgres profile for multi-instance serving. Apply migrations before
   traffic and use tenant-scoped credentials.
4. Terminate TLS at a trusted proxy, allow only expected hosts/origins, and keep
   Admin and operator surfaces behind appropriate network controls.
5. Set `LIP_SEED_DEMO=false`, `WALLET_DEMO=false`, and leave
   `LIP_TELEMETRY_ENABLED=false` unless the operator explicitly opts in.
6. Configure OIDC Authorization Code + PKCE for the wallet and replace its
   in-memory session store when multi-instance persistence is required.
7. Back up Postgres and test restore, write-freeze, webhook replay, and rollback
   against a non-production environment.
8. Run `npm run verify`, black-box conformance, adapter certification, and a
   refund/void rehearsal for the exact ordering source before cutover.

See [PostgreSQL storage](postgres.md), [Security and operations](security-and-operations.md),
[Reference wallet](wallet.md), and [self-hosted migration](../MIGRATION.md).
