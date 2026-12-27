import { describe, expect, it } from "vitest";
import type { AdminMember, AdminSnapshot, LedgerEntry } from "../types.js";
import { summarizeHome } from "../home/home-summary.js";
import { daysSince, guestAdvice, matchesGuest, overviewGuests } from "./guest-overview.js";
import { describeEntry } from "./ledger-words.js";

const now = new Date(2026, 11, 26, 18);
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

function guest(id: string, available: number, changes: Partial<AdminMember["member"]> = {}, unit = "stamps"): AdminMember {
  const balance = { account_id: id, unit, amount: available, reserved: 0, available, as_of: now.toISOString() };
  return {
    member: { member_id: id, status: "active", joined_at: daysAgo(90), attributes: { name: `${id} Lee`, email: `${id}@example.test` }, ...changes },
    balance, balances: [balance], metrics: [], expiring_balances: []
  };
}

const visit = (member: string, days: number, amount = 1, unit = "stamps"): LedgerEntry =>
  ({ entry_id: `e-${member}-${days}`, member_id: member, operation: "accrual", amount, unit, occurred_at: daysAgo(days), order_id: `${member}-${days}` });

function snapshot(members: AdminMember[], ledger: LedgerEntry[], changes: Record<string, unknown> = {}) {
  return {
    members, ledger, issued_rewards: [], customer_data: { profiles: [] },
    program: { earning: { rate: { unit: "stamps" } }, tiers: [], rewards: [{ reward_id: "roll", name: "Free half roll", cost: { amount: 8, unit: "stamps" } }] },
    ...changes
  } as unknown as AdminSnapshot;
}

const only = (data: AdminSnapshot) => overviewGuests(data, now)[0]!;

describe("overviewGuests", () => {
  it("works out visits, the usual gap, and progress to the next reward", () => {
    expect(only(snapshot([guest("ana", 3)], [visit("ana", 2), visit("ana", 9), visit("ana", 16)]))).toMatchObject({
      name: "ana Lee", email: "ana@example.test", visits: 3, usualGapDays: 7,
      lastVisitAt: daysAgo(2), firstVisitAt: daysAgo(16), next: { name: "Free half roll", have: 3, need: 8 }, ready: []
    });
  });

  it("flags the same guests as the home screen", () => {
    const data = snapshot([guest("close", 7), guest("quiet", 3), guest("new", 1)],
      [visit("close", 2), visit("quiet", 30), visit("quiet", 40), visit("quiet", 50), visit("new", 1)]);
    const flagged = overviewGuests(data, now).filter(({ attention }) => attention).map(({ member, attention }) => `${member.member.member_id}:${attention!.kind}`);
    expect(flagged.sort()).toEqual(summarizeHome(data, now).attention.map(({ memberId, kind }) => `${memberId}:${kind}`).sort());
    expect(flagged).toHaveLength(2);
  });

  it("knows marketing consent only when it is recorded", () => {
    const consent = (value: boolean) => ({ customer_data: { profiles: [{ member_id: "ana", consent: { marketing: value, source: "test", updated_at: daysAgo(1) }, updated_at: daysAgo(1) }] } });
    expect(only(snapshot([guest("ana", 1)], [], consent(true))).marketingConsent).toBe(true);
    expect(only(snapshot([guest("ana", 1)], [], consent(false))).marketingConsent).toBe(false);
    expect(only(snapshot([guest("ana", 1)], [])).marketingConsent).toBeUndefined();
    // Guests who join at checkout carry it on the member record.
    expect(only(snapshot([guest("ana", 1, { attributes: { marketing_consent: true } })], [])).marketingConsent).toBe(true);
    expect(only(snapshot([guest("ana", 1, { attributes: { marketing_consent: true } })], [], consent(false))).marketingConsent).toBe(false);
  });

  it("treats a guest nobody asked as unasked, and lets either no win", () => {
    const profile = (marketing: boolean, source: string) => ({ customer_data: { profiles: [{ member_id: "ana", consent: { marketing, source, updated_at: daysAgo(1) }, updated_at: daysAgo(1) }] } });
    expect(only(snapshot([guest("ana", 1)], [], profile(false, "not_asked"))).marketingConsent).toBeUndefined();
    expect(only(snapshot([guest("ana", 1, { attributes: { marketing_consent: false } })], [], profile(true, "api"))).marketingConsent).toBe(false);
  });

  it("uses the newest contact details, and none for an erased guest", () => {
    const profiles = [{ member_id: "ana", display_name: "Ana New", email: "new@example.test", consent: { marketing: true, source: "api", updated_at: daysAgo(1) }, updated_at: daysAgo(1) }];
    expect(only(snapshot([guest("ana", 1)], [], { customer_data: { profiles } }))).toMatchObject({ name: "Ana New", email: "new@example.test" });

    const { attributes: _gone, ...erased } = guest("ana", 1, { status: "closed", identities: [{ type: "loyalty_id", value: "ana", issuer: "lip-erasure" }] }).member;
    const overview = only(snapshot([{ ...guest("ana", 1), member: erased }], [], { customer_data: { profiles } }));
    expect(overview.name).toBe("ana");
    expect(overview.email).toBeUndefined();
    expect(overview.marketingConsent).toBeUndefined();
  });

  it("uses the imported name when the member record has none, here and on the home screen", () => {
    const profiles = [{ member_id: "m1", display_name: "Ina Park", email: "ina@example.test", consent: { marketing: true, source: "import", updated_at: daysAgo(1) }, updated_at: daysAgo(1) }];
    const data = snapshot([guest("m1", 7, { attributes: {} })], [visit("m1", 1)], { customer_data: { profiles } });
    expect(only(data)).toMatchObject({ name: "Ina Park", email: "ina@example.test" });
    expect(summarizeHome(data, now).attention[0]?.name).toBe("Ina Park");
  });

  it("lists rewards a guest can already pay for with points", () => {
    const rewards = [{ reward_id: "a", name: "$5 off", cost: { amount: 500, unit: "points" } }, { reward_id: "b", name: "Free entree", cost: { amount: 1000, unit: "points" } }];
    const data = snapshot([guest("pat", 620, {}, "points")], [visit("pat", 1, 620, "points")], { program: { earning: { rate: { unit: "points" } }, tiers: [], rewards } });
    expect(only(data)).toMatchObject({ ready: ["$5 off"], next: { name: "Free entree", have: 620, need: 1000 } });
  });
});

describe("guestAdvice", () => {
  it("gives the same reason and day count as the home screen", () => {
    const morning = new Date(2026, 11, 26, 9);
    const evening = (days: number) => ({ ...visit("q", days), occurred_at: new Date(2026, 11, 26 - days, 20).toISOString() });
    const quiet = overviewGuests(snapshot([guest("q", 3)], [evening(22), evening(30), evening(38)]), morning)[0]!;
    expect(quiet.attention?.reason).toContain("22 days");
    expect(guestAdvice(quiet, morning).title).toContain("22 days");

    const rewards = [{ reward_id: "s", name: "Free soup", cost: { amount: 4, unit: "stamps" } }, { reward_id: "r", name: "Free roll", cost: { amount: 8, unit: "stamps" } }];
    const close = only(snapshot([guest("c", 7)], [visit("c", 2)], { program: { earning: { rate: { unit: "stamps" } }, tiers: [], rewards } }));
    expect(close.attention?.kind).toBe("one-away");
    expect(guestAdvice(close, now)).toMatchObject({ title: "One visit away from: Free roll", detail: expect.stringContaining("Free soup") });
  });

  const advice = (member: AdminMember, ledger: LedgerEntry[], changes = {}) => guestAdvice(only(snapshot([member], ledger, changes)), now);

  it("says what to do for each kind of guest", () => {
    expect(advice(guest("a", 7), [visit("a", 2)])).toMatchObject({ title: "One visit away from: Free half roll", tone: "one-away" });
    expect(advice(guest("a", 3), [visit("a", 30), visit("a", 40), visit("a", 50)])).toEqual({
      title: "Hasn't been in for 30 days", detail: "Used to come about every 10 days. A good time to say hello.", tone: "quiet"
    });
    expect(advice(guest("a", 0), [visit("a", 2)], { issued_rewards: [{ issued_reward_id: "i", member_id: "a", reward_id: "roll", status: "issued", issued_at: daysAgo(2) }] }))
      .toMatchObject({ title: "Has a reward to use: Free half roll", tone: "reward-ready" });
    expect(advice(guest("a", 3), [visit("a", 2), visit("a", 5)]).title).toBe("5 more stamps for: Free half roll");
    expect(advice(guest("a", 0), []).title).toBe("Hasn't visited yet");
    expect(advice(guest("a", 7, { status: "suspended" }), [visit("a", 2)]).title).toBe("This account is suspended");
  });
});

describe("guest helpers", () => {
  it("searches name, email, and member id, ignoring case and spaces", () => {
    const ana = only(snapshot([guest("ana", 1)], []));
    expect(["ANA l", " ana@ex", "ana"].every((query) => matchesGuest(ana, query))).toBe(true);
    expect(matchesGuest(ana, "ben")).toBe(false);
  });

  it("counts calendar days, not 24-hour blocks", () => {
    expect(daysSince(new Date(2026, 11, 26, 1).toISOString(), now)).toBe("Today");
    expect(daysSince(new Date(2026, 11, 25, 23).toISOString(), now)).toBe("Yesterday");
    expect(daysSince(new Date(2026, 11, 20, 9).toISOString(), now)).toBe("6 days ago");
  });

  it("describes ledger entries in plain words", () => {
    const entry = visit("ana", 1);
    expect(describeEntry(entry)).toBe("earned 1 stamp");
    expect(describeEntry({ ...entry, operation: "adjustment", amount: -1 })).toBe("had 1 stamp taken back");
    expect(describeEntry({ ...entry, operation: "adjustment", amount: -8, adjustment_id: "stamp-ana-1-reset" })).toBe("filled a card and earned a reward");
    expect(describeEntry({ ...entry, operation: "redemption", amount: -500, unit: "points" })).toBe("spent 500 points on a reward");
  });
});
