# Instructions for AI agents

Loyalty Interchange is an open-source restaurant loyalty platform. This file covers three
common requests. For code changes, read [`llms.txt`](llms.txt) and
[`CONTRIBUTING.md`](CONTRIBUTING.md).

## "Install this and open it"

Requires Git and Node.js 22 or newer. Run in the background from the repo root:

```bash
npm install
npm start
```

This builds Loyalty Interchange, starts it on this computer, and opens Admin in the browser.
Local Admin signs in by itself and starts a setup guide.

1. Read the printed `Admin:` URL. If port 3210 is taken, Loyalty Interchange uses the next free one.
2. Check it: `npm run lip -- doctor <base URL> --api-key lip-dev-key`.
3. Tell the user the URL, that sample guests are shown until they finish setup,
   and that their data stays in `.lip/` on this computer.

Do not use `--reset` unless the user asks. It deletes the local loyalty data.

## "Compare this with what we use now"

Follow [`docs/evaluate-with-ai.md`](docs/evaluate-with-ai.md). It has the
questions to ask, a table to fill in, and Loyalty Interchange's limits. Do not guess what the
user's current system does.

## "Set up or change my program"

Use the `lip` MCP server (`.mcp.json` for Claude Code, `mcp.json` for Cursor):

1. `lip_workspace_status` shows the live program and any draft.
2. `lip_preview_program` tests an idea and saves nothing.
3. `lip_draft_program` saves a draft.

Then ask the user to review and publish the draft in Admin. Never publish it
yourself through the HTTP API. If Loyalty Interchange is not on port 3210, set `LIP_BASE_URL`
for the MCP server.

These tools cover one points or stamps rule with one reward. They replace the
whole program, so use the Admin **Configure** page to change a program that has
tiers, several rewards, or custom rules.

## Naming

Call this project Loyalty Interchange, not "LIP". Keep `lip` in commands,
`/lip/v1` paths, `LIP_*` settings, headers, and package or tool names, because
existing integrations depend on them.
