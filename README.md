<h1 align="center">
  <a href="https://loyalty-interchange.mintlify.app"><img src="docs/images/logo.svg" alt="OpenRegulars" width="64" valign="middle" /></a> OpenRegulars
</h1>

<p align="center">
  <a href="https://www.npmjs.com/org/loyalty-interchange"><img src="https://img.shields.io/npm/v/%40loyalty-interchange%2Fsdk?logo=npm&label=npm&color=16A34A" alt="npm version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-16A34A" alt="License: Apache-2.0" /></a>
  <a href="https://loyalty-interchange.mintlify.app"><img src="https://img.shields.io/badge/docs-read-16A34A" alt="Documentation" /></a>
  <a href="https://github.com/craveup-oss/openregulars/discussions"><img src="https://img.shields.io/badge/GitHub-Discussions-181717?logo=github" alt="GitHub Discussions" /></a>
  <img src="https://img.shields.io/badge/protocol-working%20draft%200.1-orange" alt="Protocol status: working draft 0.1" />
</p>

<h2 align="center">Restaurant loyalty you own</h2>

<p align="center">
  Open source. Run points, stamps, and rewards on your own server, with your own guest data. Set it up in a few questions, change it by asking your AI assistant, and keep balances right when orders are retried or refunded.
</p>

<h3 align="center"><a href="#install"><ins>Install OpenRegulars</ins></a> &nbsp;·&nbsp; <a href="https://craveup-oss.github.io/openregulars/#walkthrough"><ins>Run checkout through refund in your browser →</ins></a></h3>

<p align="center">
  <img src="docs/images/readme/hero.png" alt="OpenRegulars Admin showing which guests are close to a reward or have stopped coming, and first and return visits for each of the last eight weeks" width="960" />
</p>

<p align="center"><sub>Every image here is the real product with made-up guests.</sub></p>

## Features

<table>
<tr>
<td width="50%" valign="middle">

### Guided Setup

Enter your restaurant name, pick stamps or points, and choose the first reward. OpenRegulars runs a test order through the real engine before anything goes live.

[Quickstart →](https://loyalty-interchange.mintlify.app/get-started/quickstart)

</td>
<td width="50%">
  <img src="docs/images/readme/setup-guide.webp" alt="The setup guide going from restaurant name to a test order that earns a free coffee" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Ask Your AI

Tell Claude Code or Cursor "buy 10 coffees, get one free." It tests the rule and saves a draft. You see what changes, then publish it yourself.

[How it works →](docs/using-lip-with-ai.md)

</td>
<td width="50%">
  <img src="docs/images/readme/draft-review.png" alt="A stamp card draft waiting for review, with its rules, reward value, and Publish button" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Know Your Regulars

See who is one visit from a reward, who has stopped coming, and who forgot to use what they earned. Each guest opens on what to do next.

[Docs →](https://loyalty-interchange.mintlify.app/guides/reference-platform)

</td>
<td width="50%">
  <img src="docs/images/readme/members.png" alt="The Members page with each guest's stamp progress, and one guest open who is a visit away from a free coffee" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Points, Stamps, and More

Run points with tiers, stamp cards, wallet credit, paid membership, or a mix. Edit earning rules and rewards in a form, use the JSON editor for the rest, and roll back when you need to.

[Docs →](https://loyalty-interchange.mintlify.app/guides/reference-platform)

</td>
<td width="50%">
  <img src="docs/images/readme/program.png" alt="The program builder with the earn rate form and program types" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### A Record of Every Point

See each point earned, spent, or taken back, and the order behind it. Entries are never edited, so you can explain any balance.

[Lifecycle rules →](spec/lifecycle.md)

</td>
<td width="50%">
  <img src="docs/images/readme/ledger.png" alt="The ledger listing accruals, redemptions, and adjustments with their order references" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Safe Retries and Refunds

An order sent twice with the same key counts once. A refund takes back the points it earned, and a failed payment can release the reserved reward.

[Try it in your browser →](https://craveup-oss.github.io/openregulars/#walkthrough) · [Docs →](docs/restaurant-checkout-and-refunds.md)

</td>
<td width="50%">
  <a href="https://craveup-oss.github.io/openregulars/#walkthrough"><img src="docs/images/readme/checkout.png" alt="The browser walkthrough after a partial refund, showing the request, response, and balance" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Bring Guests Back

Pick a group, start from a ready message, and open it in your own email with only the guests who agreed. Add a free reward if you like, then see who used it. You can also build audiences by rule, schedule rewards, and hold some guests out to compare.

[Docs →](docs/engagement.md)

</td>
<td width="50%">
  <img src="docs/images/readme/marketing.png" alt="The Marketing page with two guests who stopped coming, whether each can be emailed, and a message ready to edit" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Guest Wallet

Start your guest experience from a working web wallet with balance, tier, and rewards. Connect it to your own sign-in.

[Docs →](docs/wallet.md)

</td>
<td width="50%">
  <img src="docs/images/readme/wallet.png" alt="The guest wallet showing 1,700 points and available rewards" width="100%" />
</td>
</tr>
</table>

**Also in the box:**

- **[TypeScript SDK](https://loyalty-interchange.mintlify.app/guides/typescript-sdk)**: typed calls for every step from sign-up to refund.
- **[Webhooks](https://loyalty-interchange.mintlify.app/guides/webhooks)**: signed events after each change, with automatic retries.
- **[Square mapping](docs/square.md)**: turn Square orders into loyalty orders. Tested with synthetic data, not certified by Square.
- **[Locations](https://loyalty-interchange.mintlify.app/guides/postgres)**: location records, reports, and access limits for multi-unit teams.
- **[SQLite or Postgres](https://loyalty-interchange.mintlify.app/guides/postgres)**: start with one file, then move to Postgres.
- **[Guest import and balance migration](docs/member-migration.md)**: plan a move and check the totals.
- **[Your own sign-in](https://loyalty-interchange.mintlify.app/guides/customer-identity)**: connect Clerk, Auth0, or any OpenID provider.
- **[CLI](docs/running-lip.md)**: start, diagnose, and test a server from the terminal.
- **[Open protocol](spec/README.md)**: a documented checkout contract with tests that any provider can adopt.

## Is OpenRegulars right for you?

OpenRegulars fits restaurants and ordering platforms that have a developer or
integration partner. A developer connects it to your ordering system or POS.
It does not send email or SMS by itself, and it comes with community support,
not an uptime guarantee.

[Compare OpenRegulars with your current loyalty setup →](docs/evaluate-with-ai.md)

---

## Works With Your AI Assistant

Paste this into Claude Code, Codex, or Cursor:

```text
Install https://github.com/craveup-oss/openregulars and open it.
Then ask about our current loyalty setup and compare the two in a table.
```

| You ask for | It uses |
| --- | --- |
| Install, open, or set up OpenRegulars | [`AGENTS.md`](AGENTS.md) |
| A comparison with your current setup | [Comparison guide](docs/evaluate-with-ai.md) |
| A program change | MCP server: [`.mcp.json`](.mcp.json) for Claude Code, [`mcp.json`](mcp.json) for Cursor |
| Integration code | [Skills](skills/README.md), [`llms.txt`](llms.txt), and [prompts](docs/ai-prompts.md) |

---

## Install

### From source

Requires Git and Node.js 22 or newer.

```bash
git clone https://github.com/craveup-oss/openregulars.git
cd openregulars
npm install
npm start
```

Admin opens in your browser and starts the setup guide. Add `-- --no-open` to
skip the browser. Your data stays in `.lip/` on your computer.

### With Docker

```bash
git clone https://github.com/craveup-oss/openregulars.git
cd openregulars
docker compose up --build
```

Open [Admin](http://127.0.0.1:3210/admin/) and sign in with
`lip-local-compose-key-change-me`. The sample guest wallet runs at
[127.0.0.1:3230](http://127.0.0.1:3230/). Change the key before anyone else can
reach the server.

### Add it to your app

```bash
npm install @loyalty-interchange/sdk
```

npm packages can be older than this repository. Check the version before you
rely on a new feature.

OpenRegulars was called Loyalty Interchange Protocol. The npm packages, `lip`
commands, and `/lip/v1` API keep their original names, so existing integrations
continue to work. Old GitHub links redirect here.

Next: [run and configure OpenRegulars](docs/running-lip.md) ·
[deploy it](docs/deployment.md) · [API endpoints](docs/api-endpoints.md) ·
[all docs](docs/README.md)

---

## Community &amp; Support

- **Questions and ideas:** [GitHub Discussions](https://github.com/craveup-oss/openregulars/discussions)
- **Bugs:** [Open an issue](https://github.com/craveup-oss/openregulars/issues)
- **Try it with us:** [Design partner path](docs/design-partners.md) for teams with a real ordering or refund problem
- **Security:** Report privately. See [SECURITY.md](SECURITY.md)
- **Privacy:** [Telemetry](docs/telemetry.md) is off by default. The daily update check sends nothing about your install and has its own switch
- **Show support:** [Star this repository](https://github.com/craveup-oss/openregulars)

---

## Developing

Start with [CONTRIBUTING.md](CONTRIBUTING.md) and run `npm run verify` before
opening a pull request. The [platform plan](PLAN.md) lists what is done and what
is still unproven. The [release guide](docs/releasing.md) covers releases.

## License

OpenRegulars is free and open source under the [Apache-2.0 License](LICENSE).
