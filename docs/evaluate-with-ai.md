# Compare Loyalty Interchange with your current loyalty setup

Use this page to decide whether Loyalty Interchange fits your restaurant. You can fill in the
table yourself or ask an AI assistant to do it:

```text
Read docs/evaluate-with-ai.md. Interview me about our current loyalty setup,
then compare it with Loyalty Interchange in one table and give me a recommendation.
```

## Questions to answer first

1. What do you use today: a vendor, a feature of your POS, a paper card, or nothing?
2. How do guests earn, and what do they get?
3. Where do orders come from: counter, web, app, kiosk, delivery?
4. How many locations and enrolled guests do you have?
5. Can you export guests and balances?
6. What happens to points when an order is refunded?
7. Who sends your marketing messages, and from which tool?
8. Do you have a developer or an integration partner?
9. What is the main thing you want to fix?

## Comparison table

Fill in the second column from the answers. Write "Unknown" where nobody has
checked. The Loyalty Interchange column describes this repository.

| | Current setup | Loyalty Interchange |
| --- | --- | --- |
| Where data lives | | Your own SQLite file or Postgres database |
| License | | Apache-2.0, no license fee. You pay for hosting and integration work |
| Program types | | Points, stamps, wallet credit, paid membership, and combinations |
| Changing the rules | | Forms in Admin with drafts, review, and rollback. An AI assistant can write drafts |
| Orders and POS | | Your developer connects them. There is an open API, a TypeScript SDK, and a Square mapping tested only with synthetic data |
| Refunds | | Takes back earned points and can restore a used reward |
| Repeated or retried orders | | The same order counts once when the integration sends stable keys |
| Guest sign-in | | Not included. Your app or identity provider handles it |
| Guest app | | A reference web wallet to build on, not a finished app |
| Campaigns | | Segments, scheduled rewards, and attribution. Sending email, SMS, or push needs your own provider |
| Several locations | | Location records and reports. Funding settlement between franchisees is not included |
| Moving guests over | | CSV import for guests. Balances use a separate checked migration tool |
| Support | | Community support. No uptime guarantee |

## How to read the result

Loyalty Interchange is a good fit when most of these are true:

- You have a developer or integration partner.
- You want to own the loyalty data and rules.
- Refunds, retries, or several order channels cause wrong balances today.

Stay with your current setup, or choose a managed product, when any of these is true:

- Nobody can connect and run software for you.
- You need a certified POS connection today.
- You need a vendor contract with guaranteed uptime and support.

## Format for AI assistants

1. Ask the questions above first. Look up the current vendor's own
   documentation and link to it.
2. Show one table titled "Our current setup vs Loyalty Interchange", limited to rows that
   matter to this restaurant.
3. Mark every current-setup cell as told by the user, linked to a source, or unknown.
4. Recommend one option: switch, try Loyalty Interchange next to the current setup, or stay.
   Give the main reason and the biggest risk.
5. Offer one next step, such as running the setup guide with their real rules.

Do not estimate savings, revenue, or migration time without the user's numbers.

## Before you switch

Run the same paid order, duplicate order, and partial refund through both
systems and compare the balances. See
[Member and balance migration](member-migration.md) and
[Security and operations](security-and-operations.md).
