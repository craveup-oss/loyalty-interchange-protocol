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

## Guest, support, and debugging tools

With OpenRegulars running, an assistant can answer an owner's everyday
questions: who is worth getting in touch with (`lip_guests_worth_a_look`), how
one guest is doing (`lip_guest`), this week against last (`lip_week_summary`),
one guest's issued rewards wallet (`lip_list_issued_rewards`), an order's
ledger history and linked entries (`lip_order_ledger`), estimated earning and
reward eligibility for a candidate order (`lip_explain_order`), and candidate
duplicate accounts (`lip_check_account_conflicts`). The first three match
Admin Home and Members rules; `lip_explain_order` is an estimate (without
line-item exclusions or tier/membership multipliers), and
`lip_check_account_conflicts` uses its own matching rules. All seven only
read. `lip_preview_gift_payload` validates example issue-reward payloads and
webhook events locally without calling a server or issuing anything.

Results go to the AI app you connect and to whoever runs it. They carry a first
name, visit facts, account status, join date, balance, reward progress, issued
reward history (catalog `reward_id`, status, timestamps, and whether a
cancellation reason is on record), order-ledger IDs (with known guest IDs
redacted) and point movements, marketing answer, and for conflict checks,
shared-email/phone links and an Apple Private Relay boolean. A guest is called
by a reference that lasts until the AI app restarts the server, never by their
ID. Issued-reward IDs, coupon/QR values, and free-text cancellation reasons are
omitted. Raw email address, phone number and birth date stay out unless you set
`LIP_MCP_SHARE_CONTACT_DETAILS=true`, and then come only from `lip_guest` for a
guest who agreed to marketing, when nobody at the same address or number said
no (and `lip_check_account_conflicts` then excludes non-opted-in guests from
email/phone matching). A guest is looked up by reference or first name.

## Program tools

An assistant can check the live program (`lip_workspace_status`), list live and
draft rewards (`lip_list_rewards`), simulate a new program
(`lip_preview_program`), add a single reward to the unpublished draft
(`lip_add_reward_draft`), or save a draft program (`lip_draft_program`). A
person publishes the draft in Admin. Set `LIP_MCP_READ_ONLY=true` to hide every
tool that writes (`lip_add_reward_draft` and `lip_draft_program`).

It connects to `http://127.0.0.1:3210` by default. Set `LIP_BASE_URL` and
`LIP_API_KEY` for another server. Use a key with the `viewer` role for
read-only tools (guest, issued-reward, order-debug, conflict, and reward
reads), or `operator` if the assistant should preview or save drafts. See
[Using OpenRegulars with AI](https://github.com/craveup-oss/openregulars/blob/main/docs/using-lip-with-ai.md)
for the full 20-tool table, what each key can do, and how to connect Claude
Code, Claude Desktop and Cursor.

## Documentation

- Docs site: https://loyalty-interchange.mintlify.app
- Source and issues: https://github.com/craveup-oss/openregulars
- npm scope: https://www.npmjs.com/org/loyalty-interchange

## License

[Apache-2.0](./LICENSE)
