# @loyalty-interchange/mcp

Model Context Protocol server for OpenRegulars: guest questions, program drafts,
docs and validation.

Part of [OpenRegulars](https://github.com/craveup-oss/openregulars)
— an open, vendor-neutral loyalty protocol and reference platform for
restaurant, QSR, coffee, and franchise ordering systems.

## Install

```bash
npm install @loyalty-interchange/mcp
```

## Guest tools

With OpenRegulars running, an assistant can answer an owner's everyday
questions with the same rules as Admin: who is worth getting in touch with
(`lip_guests_worth_a_look`), how one guest is doing (`lip_guest`), and this week
against last (`lip_week_summary`). They only read.

Results go to the AI app you connect and to whoever runs it. They carry a first
name, visit facts, reward progress and the guest's marketing answer. A guest is
called by a reference that lasts until the AI app restarts the server, never by
their ID. Email address, phone number and birth date stay out unless you set
`LIP_MCP_SHARE_CONTACT_DETAILS=true`, and then come only from `lip_guest` for a
guest who agreed to marketing, when nobody at the same address or number said
no. A guest is looked up by reference or first name.

## Program tools

An assistant can check the live program (`lip_workspace_status`), simulate a new
one (`lip_preview_program`), and save a draft (`lip_draft_program`). A person
publishes the draft in Admin. Set `LIP_MCP_READ_ONLY=true` to hide every tool
that writes.

It connects to `http://127.0.0.1:3210` by default. Set `LIP_BASE_URL` and
`LIP_API_KEY` for another server. Use a key with the `viewer` role for guest
questions, or `operator` if the assistant should save drafts. See
[Using OpenRegulars with AI](https://github.com/craveup-oss/openregulars/blob/main/docs/using-lip-with-ai.md)
for what each key can do and how to connect Claude Code, Claude Desktop and
Cursor.

## Documentation

- Docs site: https://loyalty-interchange.mintlify.app
- Source and issues: https://github.com/craveup-oss/openregulars
- npm scope: https://www.npmjs.com/org/loyalty-interchange

## License

[Apache-2.0](./LICENSE)
