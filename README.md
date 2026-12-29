<h1 align="center">
  <a href="https://craveup-oss.github.io/openregulars/"><img src="docs/images/logo.svg" alt="OpenRegulars" width="56" valign="middle" /></a> OpenRegulars
</h1>

<p align="center">
  <a href="https://www.npmjs.com/org/loyalty-interchange"><img src="https://img.shields.io/npm/v/%40loyalty-interchange%2Fsdk?logo=npm&label=npm&color=1d4a38" alt="npm version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-1d4a38" alt="License: Apache-2.0" /></a>
  <a href="https://craveup-oss.github.io/openregulars/"><img src="https://img.shields.io/badge/website-live-1d4a38" alt="Website" /></a>
  <a href="https://loyalty-interchange.mintlify.app"><img src="https://img.shields.io/badge/docs-read-1d4a38" alt="Documentation" /></a>
  <a href="https://github.com/craveup-oss/openregulars/discussions"><img src="https://img.shields.io/badge/GitHub-Discussions-181717?logo=github" alt="GitHub Discussions" /></a>
</p>

<h2 align="center">Restaurant loyalty you actually own.</h2>

<p align="center">
  Open-source points, stamp cards, guest records, rewards, and an exact checkout ledger on your own server.<br />
  No vendor account required, no per-location fees. Checkout writes are safe to retry with the same key, and refunds post linked adjustments.
</p>

<p align="center">
  <a href="#quickstart"><strong>Quickstart</strong></a> &nbsp;&middot;&nbsp;
  <a href="https://craveup-oss.github.io/openregulars/"><strong>Website</strong></a> &nbsp;&middot;&nbsp;
  <a href="https://craveup-oss.github.io/openregulars/#walkthrough"><strong>Run checkout through refund in your browser &rarr;</strong></a>
</p>

<p align="center">
  <img src="docs/images/readme/hero.png" alt="OpenRegulars Admin showing regulars close to a reward, guests gone quiet, and weekly return visits" width="960" />
</p>

<p align="center"><sub>Screenshots use synthetic Corner Coffee, built-in sample restaurant, and demo wallet data.</sub></p>

## Quickstart

Requires Git and Node.js 22 or newer. No API key, account, or Docker needed for the first look.

```bash
git clone https://github.com/craveup-oss/openregulars.git
cd openregulars
npm install && npm start
```

Open the Admin URL printed in your terminal (default: `http://127.0.0.1:3210/admin/`). Add `-- --no-open` to skip opening the browser automatically. Data stays in `.lip/` on your machine.

### With Docker

```bash
git clone https://github.com/craveup-oss/openregulars.git
cd openregulars
docker compose up --build
```

Open [Admin](http://127.0.0.1:3210/admin/) and sign in with `lip-local-compose-key-change-me`. The sample guest wallet runs at [127.0.0.1:3230](http://127.0.0.1:3230/). Change the key before exposing the server beyond localhost.

### TypeScript SDK

```bash
npm install @loyalty-interchange/sdk
```

## What's Inside

<table>
<tr>
<td width="50%" valign="middle">

### Guided Setup

Pick a restaurant name, choose points or stamps, and set your first reward. A test order runs through the real engine before you publish anything.

[Quickstart &rarr;](https://loyalty-interchange.mintlify.app/get-started/quickstart)

</td>
<td width="50%">
  <img src="docs/images/readme/setup-guide.webp" alt="Setup guide offering to configure a restaurant or explore with sample guests first" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Drafts Before Publish

Edit earn rates and rewards in draft mode. Guests see nothing until you publish, and existing balances stay as they are. Choose points or stamps before your first real guest.

[Reference platform &rarr;](https://loyalty-interchange.mintlify.app/guides/reference-platform)

</td>
<td width="50%">
  <img src="docs/images/readme/program.png" alt="Program builder showing published revision, earn rate form, and program models" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Know Your Regulars

See guests one visit from a reward, regulars (3+ visits) gone quiet for 21 days, and unused rewards. Open any guest for visit history, stamp progress, and marketing consent.

[Admin guide &rarr;](https://loyalty-interchange.mintlify.app/guides/reference-platform)

</td>
<td width="50%">
  <img src="docs/images/readme/members.png" alt="Members page with stamp progress and marketing consent controls" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Consent-Aware Outreach

Pick a group, edit the message yourself, and open it in your own email client or copy the opted-in addresses. There is no built-in email or SMS sender; operators can queue segment messages to a webhook connector they configure.

[Engagement docs &rarr;](docs/engagement.md)

</td>
<td width="50%">
  <img src="docs/images/readme/marketing.png" alt="Marketing workspace with opted-in status and an editable email draft" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Append-Only Ledger

Earned points, captured rewards, and refund adjustments write immutable entries tied to their source order ID, so any balance can be explained after the fact.

[Lifecycle rules &rarr;](spec/lifecycle.md)

</td>
<td width="50%">
  <img src="docs/images/readme/ledger.png" alt="Audit ledger showing accrual, redemption, and adjustment entries with order references" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Safe Retries and Refunds

Retries with the same `idempotency_key` return the original response instead of double-posting. Partial refunds record linked adjustments. On a failed payment, your integration reverses the hold (unreleased holds expire).

[Try it in your browser &rarr;](https://craveup-oss.github.io/openregulars/#walkthrough) &middot; [Checkout docs &rarr;](docs/restaurant-checkout-and-refunds.md)

</td>
<td width="50%">
  <a href="https://craveup-oss.github.io/openregulars/#walkthrough"><img src="docs/images/readme/checkout.png" alt="Interactive browser walkthrough after a partial refund showing request, response, and balance" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Ask Your AI (MCP)

Ask guest, campaign, receipt, or order-debugging questions—or preview a program rule and save a draft—from Claude Code, Claude Desktop, or Cursor. 31 MCP tools on `main` (29 read-only, 2 draft writes; 20 in published `0.4.2`). A human always reviews and publishes drafts in Admin.

[MCP guide &rarr;](docs/using-lip-with-ai.md)

</td>
<td width="50%">
  <img src="docs/images/readme/draft-review.png" alt="Stamp card draft waiting for human review with Publish button" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Reference Guest Wallet

Start from a responsive web wallet showing balance, tier progress, and ready rewards. Uses OIDC Authorization Code + PKCE through a BFF so merchant keys stay off guest devices.

[Wallet docs &rarr;](docs/wallet.md)

</td>
<td width="50%">
  <img src="docs/images/readme/wallet.png" alt="Reference guest wallet displaying 1,700 points and available rewards" width="100%" />
</td>
</tr>
</table>

## Works With Your AI Assistant (MCP)

OpenRegulars ships an official MCP server (`@loyalty-interchange/mcp`) with **31 tools on `main`** (29 read-only, 2 write tools hidden by `LIP_MCP_READ_ONLY=true`; 20 in published `0.4.2`) for everyday operator questions, support checks, campaign review, and integration development. It never publishes a program, changes a guest's balance, merges accounts, or sends a message.

| Ask | Tool | What it does |
| --- | --- | --- |
| "Who should I reach out to this week?" | `lip_guests_worth_a_look` | Lists regulars close to a reward, gone quiet (21 days), or holding an unused reward, with marketing consent status |
| "How is Maya doing?" | `lip_guest` | Shows visit history, reward progress, and consent for one guest |
| "Was this week better than last?" | `lip_week_summary` | Compares the last 7 days with the prior 7, plus 8-week first vs. return visits and attention-group totals (no guest details) |
| "Was this receipt already credited?" | `lip_check_receipt_claim` | Validates a missed-purchase claim against duplicate postings, adjustments, manual credits, timestamps, and program rules (read-only) |
| "Is this reward stuck online or ready at the counter?" | `lip_check_redemption_conflicts` | Separates active and overdue online checkout holds from rewards ready for in-store scan, and `lip_preview_in_store_token` previews a single-use token spec |
| "What campaigns and audiences are live?" | `lip_list_campaigns`, `lip_list_segments`, `lip_preview_segment` | Inspects campaign run counts, segment rules, and sample matching guests with consent honored |
| "What happens if we merge or erase this account?" | `lip_plan_member_merge`, `lip_member_lifecycle_plan` | Rehearses duplicate merges and suspend, reactivate, close, or erase flows without mutating anything |
| "Could this referral pair be abused?" | `lip_preview_referral_rules`, `lip_check_referral_eligibility` | Simulates referral caps and liability offline, and checks an advocate/referee pair for self-referral, status, or shared-contact risk |
| "What's live right now?" | `lip_workspace_status`, `lip_list_rewards` | Shows active rules, guest count, reward catalog, and any unpublished draft |
| "What if we did buy 10, get 1 free?" | `lip_preview_program` | Simulates the rule without saving anything (requires `operator` key) |
| "Save that as a draft" | `lip_draft_program` | Replaces the whole program with one earning rule and one reward as an unpublished draft (requires `operator` key; hidden when `LIP_MCP_READ_ONLY=true`). Use `lip_add_reward_draft` to append one reward without replacing others |

First names, visit dates, earnings, reward progress, marketing answers, and safe campaign/segment summaries go to your AI app and its provider. Last names, raw email addresses, phone numbers, birth dates, coupon/QR values, and raw guest IDs are held back by default, and guests are addressed by ephemeral session references. Use a tenant-wide `viewer` key for read-only guest, support, order, receipt, campaign, lifecycle, and referral checks (keep it private: the key itself can read all guest contact details). `lip_preview_program`, `lip_add_reward_draft`, and `lip_draft_program` require a tenant-wide `operator` key; `LIP_MCP_READ_ONLY=true` hides the two write tools without narrowing the key itself. The 11 newest tools (receipt claims, in-store codes, campaigns/segments, lifecycle/merge plans, and referrals) are on `main` and require a release after `0.4.2` (or running from source). See [Using OpenRegulars with AI](docs/using-lip-with-ai.md) for setup, key scope, privacy disclosures, and the full 31-tool table.

## Also Included

- **[Webhooks](https://loyalty-interchange.mintlify.app/guides/webhooks):** signed CloudEvents after mutations, with retries.
- **[SQLite or Postgres](https://loyalty-interchange.mintlify.app/guides/postgres):** start with a single local file, scale to tenant-scoped Postgres.
- **[CSV import & migration](docs/member-migration.md):** checksummed full-state exports, opening-balance plans, and reconciliation checks.
- **[Square mapping](docs/square.md):** maps Square orders and refunds against synthetic fixtures (not certified by Square).
- **[Your own identity provider](https://loyalty-interchange.mintlify.app/guides/customer-identity):** keep customer login in Clerk, Auth0, or your own app; checkout calls pass an opaque member ID.
- **[CLI](docs/running-lip.md):** `serve`, `doctor`, `test`, and `validate` from the terminal.
- **[Open protocol](spec/README.md):** portable checkout contract with black-box conformance tests.

## Limits (pre-1.0)

OpenRegulars is built for restaurants, ordering platforms, and agencies with a developer or technical owner to wire it to a POS or ordering flow.

- **Not a turnkey marketing SaaS:** there is no built-in email or SMS delivery. Operators can queue segment messages to a webhook connector they configure. Connecting Gmail in Settings currently supports a self-addressed test email only, and AI provider settings currently support connection tests and sample drafts (guest drafting is not wired into Admin yet).
- **Pre-1.0 software:** tests verify the supplied implementation and fixtures, not third-party production SLOs. Community support via GitHub.
- **Former name:** previously called Loyalty Interchange Protocol. npm packages (`@loyalty-interchange/*`), `lip` CLI, and `/lip/v1` routes keep those names for compatibility.

[Compare OpenRegulars with your current loyalty setup &rarr;](docs/evaluate-with-ai.md)

## Community & Support

- **Questions & ideas:** [GitHub Discussions](https://github.com/craveup-oss/openregulars/discussions)
- **Bugs:** [Open an issue](https://github.com/craveup-oss/openregulars/issues)
- **Design partners:** [Bring one real ordering or refund edge](docs/design-partners.md)
- **Security:** Report privately via [SECURITY.md](SECURITY.md)
- **Privacy:** [Telemetry](docs/telemetry.md) is off by default. The landing page makes one disclosed unauthenticated request to GitHub for the star badge. The daily update check is **on by default**, can be turned off in Settings &gt; About or with `LIP_UPDATE_CHECK=false`, sends no install details, and exposes the server's IP address to GitHub.

## Developing & License

See [CONTRIBUTING.md](CONTRIBUTING.md) and run `npm run verify` before opening a PR. Free and open source under the [Apache-2.0 License](LICENSE).
