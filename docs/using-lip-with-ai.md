# Using OpenRegulars with AI

OpenRegulars is designed for agent-assisted development.
Whether you are using Cursor, Claude Code, Codex, or another coding agent to
build a restaurant loyalty integration, or wiring an automation that reacts to
loyalty events, these guides cover the fastest path from zero to a correct
implementation.

Canonical source and install examples use
[`craveup-oss/openregulars`](https://github.com/craveup-oss/openregulars).

OpenRegulars is not an identity provider. Your app or backend-for-frontend (BFF) owns
customer sign-in; OpenRegulars owns the loyalty ledger. Agents should follow that split
unless you are building a provider adapter.

## Install, compare, and set up by asking

Ask your assistant to do any of these:

- "Install OpenRegulars and open it." It follows [`AGENTS.md`](../AGENTS.md).
- "Compare OpenRegulars with our current loyalty setup." It follows [Compare OpenRegulars with your current loyalty setup](evaluate-with-ai.md).
- "Make it buy 10 coffees, get one free." It previews the rule and saves a draft. You publish it in Admin.
- "Who should I get in touch with this week?" It lists guests close to a reward or gone quiet, by first name. See [Ask about your guests](#ask-about-your-guests).

## Start here: `llms.txt`

The repo root includes [`llms.txt`](../llms.txt), a compact index of the
normative spec, OpenAPI contract, SDK entry points, CLI commands, and the files
agents should read before changing behavior. Point your agent at it first:

```text
@llms.txt
```

If your tool supports URL context, prefer the checked-in file in the clone over
generated summaries.

## Skills

OpenRegulars ships installable [Agent Skills](https://agentskills.io/) in the `skills/`
directory. They give coding agents specialized knowledge for checkout lifecycle,
webhooks, the BFF pattern, SDK usage, and conformance.

```bash
npx skills add .
```

Install one skill:

```bash
npx skills add . --skill lip-checkout
```

| Skill             | When to use                                    |
| ----------------- | ---------------------------------------------- |
| `lip`             | **Router** — start here                        |
| `lip-cli`         | `serve`, `doctor`, `test`, `validate`          |
| `lip-sdk`         | `LipClient`, idempotency, errors               |
| `lip-checkout`    | evaluate → reserve → accrue → capture → refund |
| `lip-webhooks`    | signed CloudEvents, receivers                  |
| `lip-bff`         | customer app + backend-for-frontend            |
| `lip-conformance` | doctor, test, e2e patterns                     |

Works with Cursor, Claude Code, Codex, Windsurf, GitHub Copilot, and other
agents that support skills. See [`skills/README.md`](../skills/README.md).

`lip init` prints the install command when you bootstrap a new project.

## CLI

The `lip` CLI is the primary tool for agents and humans to validate, serve, and
test an OpenRegulars deployment. From the repo root:

```bash
npm run lip -- init
npm run lip -- serve --api-key lip-dev-key
npm run lip -- doctor http://127.0.0.1:3210 --api-key lip-dev-key
npm run lip -- test http://127.0.0.1:3210 --api-key lip-dev-key
```

Useful commands for agent workflows:

| Command                                         | Purpose                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| `lip init`                                      | Create `lip.config.json` with default base URL and API key env var |
| `lip serve`                                     | Start the reference API, Admin dashboard, and SQLite sandbox       |
| `lip serve --program ./my-program.json`         | Boot with a custom program definition                              |
| `lip doctor`                                    | Check discovery, health, auth, and capabilities                    |
| `lip test`                                      | Run baseline non-destructive HTTP conformance checks               |
| `lip validate -s FoodserviceOrder ./order.json` | Validate a payload against a schema                                |
| `lip schemas`                                   | List schema names accepted by `lip validate`                       |

Load a custom program when building a brand-specific integration (for example
a demo rewards program in a companion app):

```bash
LIP_WEBHOOK_URL=http://127.0.0.1:8787/loyalty/webhook \
LIP_WEBHOOK_SECRET=your-shared-secret \
npm run lip -- serve --program ./my-program.json --api-key lip-dev-key
```

See [Getting started](getting-started.md) and [Five-minute quickstart](quickstart.md)
for the full local setup path.

## Spec and OpenAPI as agent context

OpenRegulars's contract is machine-readable. Before implementing or modifying loyalty
behavior, agents should load:

| Resource               | Path                                                                                | Use when                                          |
| ---------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------- |
| OpenAPI 3.1 binding    | [`spec/openapi.yaml`](../spec/openapi.yaml)                                         | HTTP paths, auth, request/response shapes         |
| JSON Schemas           | [`spec/schemas/`](../spec/schemas/)                                                 | Payload validation and code generation            |
| Lifecycle rules        | [`spec/lifecycle.md`](../spec/lifecycle.md)                                         | Reserve → capture → reverse, refunds, idempotency |
| Foodservice profile    | [`spec/profiles/foodservice.md`](../spec/profiles/foodservice.md)                   | Order lines, modifiers, tenders, earning rules    |
| Webhook profile        | [`spec/webhooks.md`](../spec/webhooks.md)                                           | Signature verification and deduplication          |
| Full lifecycle example | [`examples/typescript/full-lifecycle.ts`](../examples/typescript/full-lifecycle.ts) | End-to-end SDK usage                              |

When docs and spec disagree, treat `spec/` as canonical.

Recommended agent read order for a new integration:

1. [`llms.txt`](../llms.txt)
2. [`spec/lifecycle.md`](../spec/lifecycle.md)
3. [`examples/typescript/full-lifecycle.ts`](../examples/typescript/full-lifecycle.ts)
4. [`docs/typescript-sdk.md`](typescript-sdk.md)
5. [`docs/api-endpoints.md`](api-endpoints.md)

## TypeScript SDK

The idiomatic client handles protocol context, validation, typed errors, and
retry-safe reads. Agents should prefer `LipClient` over hand-rolled `fetch`
calls:

```ts
import { LipClient } from "@loyalty-interchange/sdk";

const lip = new LipClient({
  baseUrl: process.env.LIP_URL!,
  apiKey: process.env.LIP_API_KEY!,
  source: { system: "my-ordering-app", instance: "production" },
});

const evaluation = await lip.orders.evaluate({
  member_id: memberId,
  order: draftOrder,
});
```

Mutations must use stable idempotency keys derived from business identifiers
(order id, reservation id), not random UUIDs per attempt:

```ts
await lip.accruals.post(
  { member_id: memberId, order },
  { idempotencyKey: `accrual:${order.order_id}` },
);
```

Run the runnable example:

```bash
npm run example:sdk
```

See [TypeScript SDK](typescript-sdk.md) for operations, money helpers, the order
builder, and webhook verification.

## Webhooks and event-driven agents

The reference platform emits signed CloudEvents after successful mutations
(enrollment, accrual, adjustment, reserve, capture, reverse). Enable delivery
with environment variables or the `webhooks` option on `createDemoPlatform`.

Receivers must verify the raw body with `verifyWebhook` from
`@loyalty-interchange/sdk` and deduplicate on CloudEvent `source` + `id`. See
[Webhook delivery](webhook-delivery.md) for configuration and semantics.

This is the primary event surface for agents that need to react to loyalty
changes without polling the ledger. A typical pattern:

1. Your BFF or worker exposes `POST /loyalty/webhook`.
2. The OpenRegulars server pushes signed events after mutations.
3. The receiver verifies, deduplicates, and triggers downstream automation
   (CRM sync, push notifications, analytics).

A reference BFF that implements this pattern typically exposes received
events at an endpoint like `GET /loyalty/events` for local inspection.

## Build integrations with AI coding tools

### The BFF pattern

Mobile and web apps should not hold the OpenRegulars merchant API key. Agents building
customer-facing apps should introduce a thin backend that:

- Owns customer auth (email, OTP, social — outside OpenRegulars today)
- Maps app users to `member_id` and enrolls via `members/enroll`
- Prices orders server-side and calls `orders/evaluate` for earn/redeem previews
- Runs checkout: `redemptions/reserve` → payment → `accruals` →
  `redemptions/capture`, with `redemptions/reverse` on failure
- Posts `orders/adjust` on refunds

A typical reference for this pattern is a mobile app → Node BFF → OpenRegulars server
stack, with webhooks wired for event inspection.

### Checkout preview

Never compute points or reward eligibility client-side when the program can
change (tiers, campaigns, availability windows). Call `orders/evaluate` from
your BFF and surface `estimated_accrual` and `rewards[].status` to the app.

### Conformance before you ship

Agents should run these checks after implementing loyalty flows:

```bash
npm run lip -- doctor http://127.0.0.1:3210 --api-key lip-dev-key
npm run lip -- test http://127.0.0.1:3210 --api-key lip-dev-key
npm run test
```

For a full-stack integration, add HTTP end-to-end tests that boot the real
server and drive the lifecycle end to end.

## Use OpenRegulars's MCP server

OpenRegulars includes an official MCP server. It lets your own AI app answer
everyday questions about your guests, and preview and draft your loyalty
program. It also exposes spec lookups, the `llms.txt` index, OpenAPI operation
lists, schema validation, checkout lifecycle checklists, and SDK snippets — so
agents do not guess loyalty semantics from training data.

The assistant reads and drafts. It never sends a message, changes a guest's
points or rewards, or publishes a program. You do those in Admin.

### Connect your AI app

Make a key for the assistant in Admin first (see
[which key to use](#read-only-mode-and-which-key-to-use)), then put it in place
of `PASTE-YOUR-KEY-HERE`. Use your own server address in place of
`https://loyalty.example.com`. The computer that runs the AI app needs Node.js
22 or newer.

**Claude Code.** Run one command
([Claude Code documentation](https://code.claude.com/docs/en/mcp)):

```bash
claude mcp add --env LIP_BASE_URL=https://loyalty.example.com --env LIP_API_KEY=PASTE-YOUR-KEY-HERE --env LIP_MCP_READ_ONLY=true --transport stdio --scope user openregulars -- npx -y @loyalty-interchange/mcp
```

Then start Claude Code and type `/mcp` to check that `openregulars` is
connected.

**Claude Desktop.** Open Settings from the Claude menu, choose Developer, then
Edit Config. This opens `claude_desktop_config.json`. Add the block below, save,
quit Claude Desktop completely, and open it again
([Claude Desktop documentation](https://modelcontextprotocol.io/docs/develop/connect-local-servers)).

**Cursor.** Add the same block to `~/.cursor/mcp.json` in your home folder
([Cursor documentation](https://cursor.com/docs/context/mcp); the page may
open under the name Grok Build, and the file is the same). Do not put a key in
a project's own `.cursor/mcp.json`, which can end up shared with other people.

```json
{
  "mcpServers": {
    "openregulars": {
      "command": "npx",
      "args": ["-y", "@loyalty-interchange/mcp"],
      "env": {
        "LIP_BASE_URL": "https://loyalty.example.com",
        "LIP_API_KEY": "PASTE-YOUR-KEY-HERE",
        "LIP_MCP_READ_ONLY": "true"
      }
    }
  }
}
```

All three apps keep the key in a file on your computer. Treat that file like a
password. To stay on one version of the MCP server, add it after the package
name, for example `@loyalty-interchange/mcp@1.2.3`.

Building Admin or another tool? `connectionHelp` from
`@loyalty-interchange/mcp/connection-help` returns these snippets for a server
address, and `assistantStatus` from `@loyalty-interchange/mcp/assistant-status`
turns a key's last-used time into a sentence such as "Working. Your assistant
last asked OpenRegulars something 5 minutes ago."

**Working in a clone?** Claude Code offers the `lip` server from `.mcp.json`,
and Cursor reads the repo root [`mcp.json`](../mcp.json). Both run
`npx tsx packages/mcp/src/server.ts` against `http://127.0.0.1:3210`. Run it
standalone with `npm run mcp`.

### Ask about your guests

Once connected, ask in your own words:

- "Who should I get in touch with this week?"
- "How is Maya doing?"
- "Was this week better than last week?"
- "Was order #4821 already credited, or is it missing points?"
- "Which rewards are held online vs. ready to scan in-store?"
- "What campaigns are active, and who matches the VIP segment?"

| Tool                             | What it answers                                                                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `lip_guests_worth_a_look`        | Guests close to a reward, gone quiet, or holding a reward they have not used, and why                                                         |
| `lip_guest`                      | One guest's visits, progress toward the next reward, and whether they agreed to marketing                                                     |
| `lip_week_summary`               | Visits in the last 7 days against the 7 before, and eight weeks of first and return visits                                                    |
| `lip_list_issued_rewards`        | One guest's issued rewards/coupons wallet (active, reserved, redeemed, expired, cancelled) without code/QR values, guest IDs, or issued-reward IDs |
| `lip_order_ledger`               | Ledger entries, linked adjustments/reversals (including across orders), and reservations for one order ID                                     |
| `lip_explain_order`              | Estimates why a candidate order earns points or passes/fails each reward against the live program rules                                       |
| `lip_check_receipt_claim`        | Validates a missed-purchase receipt claim for duplicates, linked adjustments, manual credits, timestamps, channel, spend, and policy checks   |
| `lip_summarize_unlinked_orders`  | Lists up to 25 recent order anomalies (reversals/adjustments and orphaned reservations) using session references only                         |
| `lip_check_redemption_conflicts` | Separates active and overdue online checkout holds from rewards ready for in-store scan and unverified/blocked rewards                        |
| `lip_preview_in_store_token`     | *(Offline)* Builds a placeholder single-use in-store token contract separated from online checkout holds                                      |
| `lip_list_campaigns`             | Lists reward campaigns with status, schedule, holdout, attribution window, and `BigInt` totals over the server's latest 100 retained runs     |
| `lip_list_segments`              | Lists static and dynamic segments with member counts and safe rule summaries (including `has_email`/`has_phone` flags)                        |
| `lip_preview_segment`            | Previews a saved segment or inline filter with sample guests, consent honored, and uncheckable-rule flags                                     |
| `lip_check_account_conflicts`    | Candidate duplicate accounts (shared phone, shared email, or same first name as a weak signal) without merging                                |
| `lip_plan_member_merge`          | Rehearses merging a source account into a target account: balances, blockers, reward transfers, consent precedence, and runbook steps         |
| `lip_member_lifecycle_plan`      | Rehearses suspend, reactivate, close, or erase actions with balance/reservation blockers and data-retention notes                             |
| `lip_preview_referral_rules`     | *(Offline)* Validates referral bonuses, ISO-4217 currency, caps, and worst-case `BigInt` liability per advocate with anti-abuse checks        |
| `lip_check_referral_eligibility` | Checks an advocate/referee pair for self-referral, account status, referee order and non-accrual ledger history, marketing rules, and shared-contact signals |

The first three tools (`lip_guests_worth_a_look`, `lip_guest`, and
`lip_week_summary`) use the same rules as Admin Home and Members, so the
assistant and the screen agree. `lip_explain_order` is an estimate that does
not apply line-item exclusions or tier/membership multipliers, so actual
accrual can differ. `lip_check_account_conflicts`, `lip_plan_member_merge`, and
`lip_check_referral_eligibility` use normalized email/phone matching (including
US/international country-code rules and labeled extension stripping) and never
expose raw emails, phone numbers, or internal IDs. All eighteen tools above are
read-only; `lip_preview_gift_payload`, `lip_preview_in_store_token`, and
`lip_preview_referral_rules` run locally without calling a server.

### What leaves your server

The MCP server is a small program your AI app starts on your computer. It asks
your OpenRegulars server for guest, order, or campaign records with the key you
gave it. It then passes part of them to the AI app, and so to the company that
runs that app and its model.

| Passed to the AI app                                                                                                                                                                   | Kept back                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| First name                                                                                                                                                                             | Last name, email address, phone number, birth date                                                        |
| Visit dates, account status, join date, balance, tier, membership plan status, and how much each visit earned                                                                       | The guest's ID in your ordering system and issued-reward IDs                                              |
| Progress toward the next reward, issued-reward history (catalog `reward_id`, status, timestamps, and whether a cancellation reason is on record), and rewards ready to use             | Coupon/QR values, free-text cancellation reasons, notes, and other stored guest details                   |
| Order, ledger-entry, reservation, adjustment, and location IDs (known guest IDs redacted), exact timestamps, UTC hold expiry times, and point movements                                | Staff accounts, keys, webhook addresses, message settings                                                 |
| Campaign and segment metadata, schedules, rule summaries (`has_email`/`has_phone` presence booleans and sanitized attribute key names), and aggregate run counts (`issued`, `skipped`, `failed`, `holdout`) | Campaign run actors, raw error strings, member IDs inside segments, and raw attribute values              |
| Marketing answer (`yes`, `no`, `by email only`, or `not asked`); shared-email/phone links for `lip_check_account_conflicts`, `lip_plan_member_merge`, and `lip_check_referral_eligibility`; and Apple Private Relay booleans for `lip_check_account_conflicts` and `lip_plan_member_merge` | Raw email addresses and phone numbers used to compute those links                                         |

- **Guest references.** A result calls a guest by first name and a reference
  such as `guest-3e6bf4d75ee0f5cf`, never by their ID, because an ID can be a
  phone number or email address. References are made new every time the AI app
  starts the MCP server. They do not carry over between sessions: for an old
  one, the assistant is told to ask for the list again.
- **Contact details are off.** To let the assistant see one guest's full name,
  email address, phone number and birth date, set
  `LIP_MCP_SHARE_CONTACT_DETAILS=true`. They are then given only by `lip_guest`,
  and only for a guest who agreed to marketing. A no wins: they are also
  held back when another guest with the same email address or phone number said
  no. Phone numbers are compared by their last seven digits, so a country code
  makes no difference. Lists never carry them. When contact details are on, `lip_check_account_conflicts`,
  `lip_plan_member_merge`, and `lip_check_referral_eligibility` also omit
  email/phone matching (and hide Apple Private Relay flags) for held-back guests
  who have not agreed to marketing, are closed, or share a refused contact, so
  results are not a full duplicate scan.
- **Looking a guest up.** The assistant finds a guest by a reference or by
  first name. Last names are not checked, and the answer says so when you give
  one, so two guests with the same first name are told apart by their visits.
  With contact details on, an email address or phone number also finds a guest
  whose details may be given.
- **Redaction and text safety.** Guest names (and shared contact fields in
  `lip_guest`) are put on one line, stripped of hidden characters, and wrapped
  in `<guest_text>` so the assistant treats them strictly as data and never
  follows instructions inside them. For "Lopez, Ana" the name shown is Ana. A
  first word that holds a digit, an `@` or joined words, such as `maya.chen`,
  is not shown. A full name typed as one word, as in Korean, is shown whole.
  In guest, order, and campaign tools, campaign, segment, tier, and reward
  labels are also flattened onto one line with hidden characters stripped and
  angle brackets escaped; campaign, segment, tier, and reward names redact
  known member IDs on token boundaries before 80-character truncation, order and
  receipt ledger IDs redact known member IDs before 80-character truncation, and
  in-store hold order/location/non-catalog reward IDs redact known member IDs,
  issued-reward IDs, email substrings, and formatted phone patterns before
  80-character truncation (coupon/QR values and unformatted phone numbers
  stripped during snapshot parsing cannot be matched inside arbitrary ID text).
- **Nothing is stored by the MCP server.** It keeps no copy of guest records
  between questions. Your AI app does keep what it was told in its own
  conversation history, which OpenRegulars cannot reach: erasing a guest in
  Admin does not remove them from past conversations.
- **Erasure retention limits.** On the server itself, `eraseMember` does not
  clear free-text `cancellation_reason` on issued rewards or `reason` on manual
  adjustments, and phone/email values used as `member_id` remain in the ledger.
  Avoid storing personal data in those fields.
- **Marketing.** The list and each guest's details show the marketing answer.
  As on Admin's Marketing page, it reads no when someone else with the same
  email address said no. When someone else with the same phone number said no,
  it reads by email only, or no if the guest has no email address. An older
  address or number on record counts too. Send offers only to guests marked
  yes, and only by email to those marked by email only. No tool here sends
  anything.

### Known server and protocol gaps surfaced by the tools

- **No native merge, suspend, or reactivate endpoints.** Admin exposes `cancel`
  and `erase`, not `/admin/api/v1/members/merge`, `suspend`, or `reactivate`.
  `lip_plan_member_merge` and `lip_member_lifecycle_plan` return read-only
  rehearsals and manual runbook steps.
- **No location directory in the live snapshot.** `GET /admin/api/v1/snapshot`
  does not emit `locations`, so live `lip_check_receipt_claim` reports
  `Location check: NOT CHECKED`.
- **Campaign run retention and `holdout` counting.** The server retains only the
  latest 100 campaign runs across all campaigns, and counts `holdout` inside
  `skipped`. `lip_list_campaigns` labels those numbers accordingly.
- **Dynamic segment consent rule.** Server-side `resolveSegmentMembers` checks
  `facts.profile?.consent.marketing` only (not `refused_contacts` or
  `member.attributes.marketing_consent`). `lip_preview_segment` honors opt-outs
  and flags rules it cannot evaluate from the snapshot.
- **No Admin UI manual-adjustment form.** Use
  `POST /lip/v1/ledger/manual-adjustments` and include `order_id` in `reason`
  so `lip_check_receipt_claim` can spot duplicate manual credits.
- **In-store channel literal.** `"in_store"` is not a literal in
  `OrderChannelSchema`, and `RedemptionReservationSchema` does not store
  `channel`.
- **No native referral attribution.** `/lip/v1` does not persist referral
  attribution natively. Track attribution in your app/BFF and issue each leg
  with distinct suffixed idempotency keys (`referral:<referral_id>:advocate`,
  `referral:<referral_id>:referee`) via `POST /lip/v1/ledger/manual-adjustments`.

### Read-only mode and which key to use

Set `LIP_MCP_READ_ONLY=true` to hide every tool that writes. Today those are
`lip_add_reward_draft` and `lip_draft_program`. The connection snippets above set
it. Versions up to 0.4.0 do not know this setting or the guest tools. The 7
tools added in 0.4.2 (`lip_list_issued_rewards`, `lip_preview_gift_payload`,
`lip_order_ledger`, `lip_explain_order`, `lip_check_account_conflicts`,
`lip_list_rewards`, and `lip_add_reward_draft`) require 0.4.2 or newer. The 11
newest tools (`lip_check_receipt_claim`, `lip_summarize_unlinked_orders`,
`lip_check_redemption_conflicts`, `lip_preview_in_store_token`,
`lip_list_campaigns`, `lip_list_segments`, `lip_preview_segment`,
`lip_plan_member_merge`, `lip_member_lifecycle_plan`,
`lip_preview_referral_rules`, and `lip_check_referral_eligibility`) are on
`main` and require a release after 0.4.2 (or running from source). With a
`viewer` key, drafting is refused by the server whatever the version.

Give the assistant its own key, made in Admin, so you can switch it off without
touching anything else. Admin shows when each key was last used, which tells
you whether the assistant is connected.

| Key role   | Works with                                                                                                                                                                         | What the key can do on the server                                                                                                      |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `viewer`   | All 29 read-only tools except `lip_preview_program` (`lip_preview_gift_payload`, `lip_preview_in_store_token`, `lip_preview_referral_rules`, and the 7 docs/spec tools need no key) | Read only. Cannot preview, draft or change anything.                                                                                   |
| `operator` | Everything, including `lip_preview_program`, `lip_add_reward_draft`, and `lip_draft_program`                                                                                       | Can save a draft but cannot publish it, roll back, change Settings, or manage keys and users. It can also do everything else Admin can. |

Two things to know before choosing:

- **A `viewer` key is the one to use for guest questions.** The tools hold
  contact details back, but the key itself can read everything Admin shows,
  including every guest's contact details, so keep it private.
- **There is no key that can only draft.** An `operator` key cannot publish,
  roll back, change Settings, or manage keys and users. Anyone holding it can
  still do all of this on the server: close or erase a guest and change their marketing answer;
  import guests; change or delete rewards in the draft, and delete the draft;
  give memberships; set up and run messages and campaigns, which give rewards
  and send through a connected message service; change audiences and locations;
  pause the server for maintenance; add or change a webhook, which sends guest
  events to another address; and post orders, points and redemptions through
  the API. The MCP server offers none of that, but the key allows it. Use an
  `operator` key only if you want drafts from the assistant.

Never give an assistant the server's main key or an `owner` or `admin` key.
The key must cover every location; a key limited to some locations cannot read
guests.

| Setting                         | Default                 | What it does                                                              |
| ------------------------------- | ----------------------- | ------------------------------------------------------------------------- |
| `LIP_BASE_URL`                  | `http://127.0.0.1:3210` | Where your OpenRegulars server is. Must be `https` unless on this computer |
| `LIP_API_KEY`                   | none                    | The assistant's key. Needed for any server not on this computer           |
| `LIP_MCP_READ_ONLY`             | off                     | Hides every tool that writes                                              |
| `LIP_MCP_SHARE_CONTACT_DETAILS` | off                     | Lets `lip_guest` give contact details for a guest who agreed to marketing |

### MCP tools

OpenRegulars exposes **31 MCP tools** (29 read-only, 2 write tools hidden by `LIP_MCP_READ_ONLY=true`):

| Tool                             | Purpose                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `lip_guests_worth_a_look`        | Guests worth getting in touch with, and why                                                                                           |
| `lip_guest`                      | One guest's visits, reward progress and marketing answer                                                                              |
| `lip_week_summary`               | This week compared with last                                                                                                          |
| `lip_list_issued_rewards`        | One guest's issued rewards/coupons wallet (omits code/QR values, guest IDs, and issued-reward IDs)                                    |
| `lip_preview_gift_payload`       | *(Offline)* Preview and validate an issue-reward request and webhook event locally                                                    |
| `lip_order_ledger`               | Ledger entries, linked adjustments/reversals (including across orders), and reservations for one order ID                             |
| `lip_explain_order`              | Estimate earning and reward eligibility for a candidate order                                                                         |
| `lip_check_receipt_claim`        | Validate a missed-purchase receipt claim without mutating or crediting points                                                         |
| `lip_summarize_unlinked_orders`  | Triage up to 25 recent order anomalies (reversals/adjustments and orphaned reservations) using session references only                |
| `lip_check_redemption_conflicts` | Separate online checkout holds and overdue holds from rewards ready to scan in-store                                                  |
| `lip_preview_in_store_token`     | *(Offline)* Build a placeholder single-use in-store redemption token contract                                                         |
| `lip_list_campaigns`             | List campaigns with schedules, holdout, attribution window, and `BigInt` run counts (latest 100 retained runs)                        |
| `lip_list_segments`              | List static and dynamic segments with member counts and safe rule summaries                                                           |
| `lip_preview_segment`            | Preview matching guests for a saved segment or inline filter with opt-outs honored                                                    |
| `lip_check_account_conflicts`    | Find candidate duplicate accounts without merging or exposing raw contacts                                                            |
| `lip_plan_member_merge`          | Rehearse merging a source account into a target account without mutating anything                                                     |
| `lip_member_lifecycle_plan`      | Rehearse suspend, reactivate, close, or erase flows with blockers and retention warnings                                              |
| `lip_preview_referral_rules`     | *(Offline)* Validate referral rules, caps, ISO-4217 currency, and worst-case `BigInt` liability per advocate                          |
| `lip_check_referral_eligibility` | Check an advocate/referee pair for self-referral, status, referee order/ledger history, consent, and shared contacts                |
| `lip_workspace_status`           | Live program, guest count, and any draft                                                                                              |
| `lip_list_rewards`               | Live reward catalog and any unpublished draft rewards (with diff)                                                                     |
| `lip_preview_program`            | Simulate a points or stamps program; saves nothing (requires `operator` key)                                                         |
| `lip_add_reward_draft`           | *(Write)* Add one reward to the unpublished draft without replacing others (requires `operator` key)                                  |
| `lip_draft_program`              | *(Write)* Save a draft program for a person to publish in Admin (requires `operator` key)                                             |
| `lip_index`                      | *(Offline)* Return `llms.txt`                                                                                                         |
| `lip_read_doc`                   | *(Offline)* Read allowed docs/spec files                                                                                              |
| `lip_list_api_operations`        | *(Offline)* Summarize `spec/openapi.yaml`                                                                                             |
| `lip_list_schemas`               | *(Offline)* Schema names for validation                                                                                               |
| `lip_validate_json`              | *(Offline)* Validate JSON against a schema                                                                                            |
| `lip_checkout_flow`              | *(Offline)* Checkout + refund lifecycle checklist                                                                                     |
| `lip_sdk_snippet`                | *(Offline)* TypeScript snippet for an operation                                                                                       |

## MCP terminology

In MCP, the **client** is the LLM application (Cursor, Claude) and the **server**
is the tool provider. The guest and program tools talk to your OpenRegulars
server and cannot publish, send, or change a guest. Runtime loyalty calls still
go through your BFF and the HTTP API.

To expose live loyalty operations as MCP tools in your product, wrap
`LipClient` in a custom server and keep the merchant key server-side.

## AI prompts

Curated prompts help agents implement OpenRegulars correctly on the first pass — enroll
flows, checkout lifecycle, webhook receivers, refund adjustments, and
conformance checks. See [AI prompts](ai-prompts.md).

## What is not in the protocol (agent pitfalls)

Agents often assume `/lip/v1` provides platform features it deliberately
leaves out. Do not implement these against the protocol:

- Customer sign-in, OTP, or social auth. OpenRegulars is a merchant-key API;
  customer authentication belongs in your BFF. See
  [Customer identity](customer-identity.md).
- Issued coupon wallets or QR check-in flows. Build these in your BFF on
  top of the portable issued-reward and redemption operations.
- Push or email delivery itself. The platform signs, retries, and journals
  messages, but provider SDKs plug in through `MessagingConnectorAdapter`.

Several features agents expect **do** exist — as non-normative platform
features under `/admin/api/v1`, not as portable protocol operations. Use them
to operate a deployment; do not depend on them for cross-vendor portability:

- Campaigns and segments, including dynamic segments and a scheduler
- Program editing at runtime: versioned drafts, validation, optimistic
  publish, retained revision history, and rollback in the Admin Configure
  view (boot-time `--program` remains available for a fixed program)
- CRM member exports as JSON or formula-safe CSV, and persisted messaging jobs

See [Reference platform](reference-platform.md) for the full platform layer.

See [Punchh compatibility](punchh-compatibility.md) for migration mapping and
[API and documentation gap analysis](api-docs-gap-analysis.md) for the full
platform comparison.
