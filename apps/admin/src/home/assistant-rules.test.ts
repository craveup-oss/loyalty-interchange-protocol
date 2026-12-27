import { describe, expect, it } from "vitest";
import { guestAdvice as adminAdvice, overviewGuests } from "../guests/guest-overview.js";
import type { AdminSnapshot } from "../types.js";
import { guestAdvice, summarizeGuests, type GuestSnapshot } from "../../../../packages/mcp/src/guest-rules.js";
import { outreachGroups } from "../marketing/outreach.js";
import { summarizeHome } from "./home-summary.js";

// An AI assistant answers guest questions with packages/mcp/src/guest-rules.ts.
// These tests fail when that file and Admin's own rules stop agreeing.

const now = new Date("2026-12-26T18:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

type Member = GuestSnapshot["members"][number];
type Entry = GuestSnapshot["ledger"][number];

function guest(id: string, available: number, member: Partial<Member["member"]> = {}, unit = "stamps"): Member {
  return {
    member: { member_id: id, status: "active", joined_at: daysAgo(90), attributes: { name: `${id} Lopez` }, ...member },
    balance: { unit, available }
  };
}

function visit(member: string, days: number, amount = 1, unit = "stamps"): Entry {
  return {
    entry_id: `e-${member}-${days}`, member_id: member, operation: "accrual", amount, unit,
    occurred_at: daysAgo(days), order_id: `${member}-${days}`
  };
}

function snapshot(members: Member[], ledger: Entry[], changes: Partial<GuestSnapshot> = {}): GuestSnapshot {
  return {
    generated_at: now.toISOString(),
    program: {
      name: "Corner Rewards",
      earning: { rate: { unit: "stamps" } },
      rewards: [{ reward_id: "roll", name: "Free half roll", cost: { amount: 8, unit: "stamps" } }]
    },
    members,
    ledger,
    issued_rewards: [],
    customer_data: { profiles: [] },
    ...changes
  };
}

const profile = (memberId: string, marketing: boolean, source: string) =>
  ({ member_id: memberId, display_name: `${memberId} Profile`, consent: { marketing, source } });

/** Every case the owner can meet on Home and Members, each seen by both sets of rules. */
const cases: Record<string, GuestSnapshot> = {
  "an empty workspace": snapshot([], []),
  "guests close to a reward, gone quiet, and holding a reward": snapshot(
    [guest("ready", 0), guest("close", 7), guest("quiet", 3), guest("new", 1), guest("never", 0)],
    [visit("ready", 3), visit("close", 2), visit("quiet", 30), visit("quiet", 40), visit("quiet", 50), visit("new", 1)],
    { issued_rewards: [{ member_id: "ready", reward_id: "roll", status: "issued" }] }
  ),
  "refunds, a finished card, and expired stamps": snapshot(
    [guest("ana", 0), guest("ben", 0), guest("cy", 0), guest("dee", 0)],
    [
      visit("ana", 1),
      { entry_id: "refund", member_id: "ana", operation: "adjustment", amount: -1, unit: "stamps", occurred_at: daysAgo(1), related_entry_id: "e-ana-1" },
      visit("ben", 2),
      { entry_id: "reset", member_id: "ben", operation: "adjustment", amount: -8, unit: "stamps", occurred_at: daysAgo(2) },
      visit("cy", 1),
      { entry_id: "expired", member_id: "cy", operation: "expiration", amount: -1, unit: "stamps", occurred_at: daysAgo(0), related_entry_id: "e-cy-1" },
      visit("dee", 1),
      { entry_id: "reversed", member_id: "dee", operation: "reversal", amount: -1, unit: "stamps", occurred_at: daysAgo(1), order_id: "dee-1" }
    ]
  ),
  "used and expired rewards, closed and suspended accounts": snapshot(
    [guest("ana", 1), guest("gone", 7, { status: "closed" }), guest("held", 7, { status: "suspended" })],
    [visit("ana", 1), visit("gone", 1), visit("held", 2)],
    {
      issued_rewards: [
        { member_id: "ana", reward_id: "roll", status: "redeemed" },
        { member_id: "ana", reward_id: "roll", status: "issued", expires_at: daysAgo(1) }
      ]
    }
  ),
  "a points program with two rewards": snapshot(
    [guest("pat", 620, {}, "points"), guest("lee", 90, {}, "points"), guest("far", 10, {}, "points")],
    [visit("pat", 1, 620, "points"), visit("lee", 2, 15, "points"), visit("lee", 5, 75, "points"), visit("far", 3, 10, "points")],
    {
      program: {
        name: "Points",
        earning: { rate: { unit: "points" } },
        rewards: [
          { reward_id: "a", name: "$5 off", cost: { amount: 100, unit: "points" } },
          { reward_id: "b", name: "Free entree", cost: { amount: 1000, unit: "points" } }
        ]
      }
    }
  ),
  "marketing answers from the profile and the member record": snapshot(
    [
      guest("yes", 1), guest("no", 1), guest("unasked", 1),
      guest("split", 1, { attributes: { name: "Split", marketing_consent: false } }),
      guest("record", 1, { attributes: { name: "Record", marketing_consent: true } }),
      guest("erased", 1, { status: "closed", identities: [{ issuer: "lip-erasure" }], attributes: undefined })
    ],
    [visit("yes", 1), visit("split", 4), visit("split", 9)],
    {
      customer_data: {
        profiles: [
          profile("yes", true, "signup"), profile("no", false, "admin"), profile("unasked", false, "not_asked"),
          profile("split", true, "api"), profile("erased", true, "signup")
        ]
      }
    }
  ),
  "guests right on the edge of each rule": snapshot(
    [guest("day20", 3), guest("day21", 3), guest("two", 2), guest("exact", 85, {}, "points"), guest("short", 84, {}, "points")],
    [
      visit("day20", 20), visit("day20", 30), visit("day20", 40),
      visit("day21", 21), visit("day21", 30), visit("day21", 40),
      visit("two", 30), visit("two", 40),
      visit("exact", 2, 15, "points"), visit("short", 2, 15, "points")
    ],
    {
      program: {
        name: "Edges",
        earning: { rate: { unit: "stamps" } },
        rewards: [
          { reward_id: "roll", name: "Free half roll", cost: { amount: 8, unit: "stamps" } },
          { reward_id: "five", name: "$5 off", cost: { amount: 100, unit: "points" } }
        ]
      }
    }
  ),
  "eight weeks of first and return visits": snapshot(
    [guest("ana", 2), guest("ben", 1)],
    [visit("ana", 1), visit("ana", 8), visit("ana", 100), visit("ben", 20), visit("ben", 27), visit("ben", 55)]
  )
};

describe("the guest rules an assistant uses", () => {
  it.each(Object.entries(cases))("agree with Admin Home for %s", (_name, data) => {
    const admin = summarizeHome(data as unknown as AdminSnapshot, now);
    const ours = summarizeGuests(data);

    expect(ours.week).toEqual(admin.week);
    expect(ours.weeks).toEqual(admin.weeks);
    expect(ours.counts).toEqual(admin.counts);
    expect(ours.attention.map(({ memberId, name, attention }) => ({ memberId, name: name ?? memberId, ...attention })))
      .toEqual(admin.attention);
  });

  it.each(Object.entries(cases))("agree with Admin Members for %s", (_name, data) => {
    const admin = overviewGuests(data as unknown as AdminSnapshot, now);
    const ours = summarizeGuests(data).guests;

    expect(ours.map((guest) => ({
      id: guest.memberId,
      name: guest.name ?? guest.memberId,
      marketingConsent: guest.marketingConsent,
      visits: guest.visits.length,
      firstVisitAt: guest.firstVisitAt,
      lastVisitAt: guest.lastVisitAt,
      usualGapDays: guest.usualGapDays,
      attention: guest.attention,
      next: guest.next,
      ready: guest.ready,
      advice: guestAdvice(guest, now)
    }))).toEqual(admin.map((guest) => ({
      id: guest.member.member.member_id,
      name: guest.name,
      marketingConsent: guest.marketingConsent,
      visits: guest.visits,
      firstVisitAt: guest.firstVisitAt,
      lastVisitAt: guest.lastVisitAt,
      usualGapDays: guest.usualGapDays,
      attention: guest.attention,
      next: guest.next,
      ready: guest.ready,
      advice: adminAdvice(guest, now)
    })));
  });

  it("never calls a guest open to email when Marketing would leave that address out", () => {
    const answers: Array<[string, string, boolean]> = [
      ["sam", "Family@example.test", true], ["jo", "family@example.test", false], ["ana", "ana@example.test", true]
    ];
    const data = snapshot(answers.map(([id]) => guest(id, 7)), answers.map(([id]) => visit(id, 1)), {
      customer_data: { profiles: answers.map(([id, email, marketing]) => ({ ...profile(id, marketing, "signup"), email })) }
    });
    const emailed = outreachGroups(overviewGuests(data as unknown as AdminSnapshot, now)).flatMap(({ reachable }) => reachable.map(({ member }) => member.member.member_id));
    const open = summarizeGuests(data).guests.filter(({ marketingConsent, emailRefused }) => marketingConsent && !emailRefused).map(({ memberId }) => memberId);
    expect(emailed).toEqual(["ana"]);
    expect(open).toEqual(emailed);
  });

  it("reads the time from the snapshot, as Admin does", () => {
    const earlier = { ...cases["eight weeks of first and return visits"]!, generated_at: daysAgo(30) };
    expect(summarizeGuests(earlier).week).toEqual(summarizeHome(earlier as unknown as AdminSnapshot, new Date(daysAgo(30))).week);
    expect(summarizeGuests(earlier).at.toISOString()).toBe(daysAgo(30));
  });

  it("stays quick with thousands of guests", () => {
    const ids = Array.from({ length: 5_000 }, (_, index) => `guest-${index}`);
    const data = snapshot(ids.map((id) => guest(id, 3)), ids.flatMap((id) => Array.from({ length: 10 }, (_, day) => visit(id, day * 3))));
    const started = performance.now();
    summarizeGuests(data);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
