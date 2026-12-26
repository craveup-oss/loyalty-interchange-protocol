---
name: lip
description: >-
  Loyalty Interchange Protocol router. Use when integrating restaurant
  loyalty, earning or redeeming points, checkout lifecycle, webhook receivers,
  the lip CLI, TypeScript SDK, BFF patterns, refunds, program definitions,
  or conformance testing. Routes to the right Loyalty Interchange skill for the task.
---

# Loyalty Interchange Skills Router

Loyalty Interchange is a **transaction protocol**, not a customer auth platform. Apps use a
backend-for-frontend (BFF) that holds the merchant API key; Loyalty Interchange holds the ledger.

Read [`llms.txt`](../../llms.txt) first. When docs and `spec/` disagree, `spec/` wins.

## By task

| Task | Skill |
| --- | --- |
| Install and open Loyalty Interchange, or set up a program | [`AGENTS.md`](../../AGENTS.md) |
| Compare Loyalty Interchange with a current loyalty setup | [`docs/evaluate-with-ai.md`](../../docs/evaluate-with-ai.md) |
| CLI: serve, doctor, test, validate | `lip-cli` |
| TypeScript SDK, LipClient, idempotency | `lip-sdk` |
| Checkout: evaluate, reserve, accrue, capture, refund | `lip-checkout` |
| Webhook delivery and verification | `lip-webhooks` |
| Mobile/web app + BFF integration | `lip-bff` |
| Conformance, schema validation, testing | `lip-conformance` |

## Quick navigation

- `/lip-cli` — terminal workflows
- `/lip-sdk` — application client
- `/lip-checkout` — earn and redeem lifecycle
- `/lip-webhooks` — signed CloudEvents
- `/lip-bff` — customer app pattern (BFF reference)
- `/lip-conformance` — doctor, test, validate

## Pitfalls (do not implement against Loyalty Interchange directly)

- Customer OTP, social login, or sessions
- Campaigns, segments, and member imports. They exist in the reference platform
  (`/platform/v1` and Admin), not in the portable `/lip/v1` protocol
- Email, SMS, or push delivery. Connect your own provider
- Publishing a program for the user. Save a draft with `lip_draft_program`; a
  person publishes it in Admin
- Client-side points math when `orders/evaluate` is available
