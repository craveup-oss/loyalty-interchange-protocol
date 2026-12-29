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

With OpenRegulars running, an assistant can answer everyday operator and
support questions across **31 MCP tools on `main`** (29 read-only, 2 draft
writes; 20 in published `0.4.2`):

- **Guests & wallet:** `lip_guests_worth_a_look`, `lip_guest`,
  `lip_week_summary`, and `lip_list_issued_rewards`.
- **Orders & receipt claims:** `lip_order_ledger`, `lip_explain_order`,
  `lip_check_receipt_claim`, and `lip_summarize_unlinked_orders`.
- **In-store redemption checks:** `lip_check_redemption_conflicts` (separates
  online checkout holds and overdue holds from rewards ready to scan in-store).
- **Campaigns & segments:** `lip_list_campaigns`, `lip_list_segments`, and
  `lip_preview_segment`.
- **Accounts, merges & referrals:** `lip_check_account_conflicts`,
  `lip_plan_member_merge`, `lip_member_lifecycle_plan`, and
  `lip_check_referral_eligibility`.
- **Offline simulators & docs (no server key required):**
  `lip_preview_gift_payload`, `lip_preview_in_store_token`,
  `lip_preview_referral_rules`, plus the 7 spec/SDK tools (`lip_index`,
  `lip_read_doc`, `lip_list_api_operations`, `lip_list_schemas`,
  `lip_validate_json`, `lip_checkout_flow`, `lip_sdk_snippet`).

`lip_guests_worth_a_look`, `lip_guest`, and `lip_week_summary` match Admin Home
and Members rules; `lip_explain_order` is an estimate (without line-item
exclusions or tier/membership multipliers); `lip_check_account_conflicts`,
`lip_plan_member_merge`, and `lip_check_referral_eligibility` use normalized
email/phone matching. All read-only tools mutate nothing and send nothing.

Results go to the AI app you connect and to whoever runs it. They carry a first
name, visit facts, account status, join date, balance, reward progress, issued
reward history (catalog `reward_id`, status, timestamps, and whether a
cancellation reason is on record), order-ledger IDs (with known guest IDs
redacted) and point movements, in-store hold order/location IDs and UTC expiry
times, campaign and segment summaries (including `has_email`/`has_phone`
presence flags and `BigInt` run totals over the server's latest 100 runs, where
`holdout` is counted inside `skipped`), marketing answer, shared-email/phone links for conflict, merge-plan, and
referral checks, and Apple Private Relay booleans for conflict and merge-plan
checks. A guest is called by an ephemeral session reference, never by their raw
ID. Issued-reward IDs, coupon/QR values, free-text cancellation reasons, and raw
campaign error strings are omitted. Before 80-character truncation, known member
IDs are redacted from order/receipt IDs and (in campaign tools, on token
boundaries) campaign/segment/tier/reward names, and known member IDs,
issued-reward IDs, email substrings, and formatted phone numbers are redacted
from in-store order/location/non-catalog reward IDs (guest and order tools
sanitize reward names without redacting embedded member IDs). Note that `eraseMember` does not clear
free-text `cancellation_reason` on issued rewards, `reason` on manual
adjustments, or phone/email values used as `member_id`.

Raw email address, phone number, and birth date stay out unless you set
`LIP_MCP_SHARE_CONTACT_DETAILS=true`, and then come only from `lip_guest` for a
guest who agreed to marketing, when nobody at the same address or number said
no (and `lip_check_account_conflicts`, `lip_plan_member_merge`, and
`lip_check_referral_eligibility` then omit email/phone matching for held-back
guests). A guest is looked up by reference or first name.

## Program tools

An assistant can check the live program (`lip_workspace_status`), list live and
draft rewards (`lip_list_rewards`), simulate a new program
(`lip_preview_program`), add a single reward to the unpublished draft
(`lip_add_reward_draft`), or save a draft program (`lip_draft_program`). A
person publishes the draft in Admin. Set `LIP_MCP_READ_ONLY=true` to hide every
tool that writes (`lip_add_reward_draft` and `lip_draft_program`).

It connects to `http://127.0.0.1:3210` by default. Set `LIP_BASE_URL` and
`LIP_API_KEY` for another server. Use a key with the `viewer` role for all
read-only tools except `lip_preview_program` (which requires `operator`), or
`operator` if the assistant should preview or save drafts. The 11 newest tools
(receipt claims, in-store codes, campaigns/segments, lifecycle/merge plans, and
referrals) are on `main` and require a release after `0.4.2` (or running from
source). See
[Using OpenRegulars with AI](https://github.com/craveup-oss/openregulars/blob/main/docs/using-lip-with-ai.md)
for the full 31-tool table, what each key can do, known protocol gaps, and how
to connect Claude Code, Claude Desktop, and Cursor.

## Documentation

- Docs site: https://loyalty-interchange.mintlify.app
- Source and issues: https://github.com/craveup-oss/openregulars
- npm scope: https://www.npmjs.com/org/loyalty-interchange

## License

[Apache-2.0](./LICENSE)
