import { describe, expect, it } from "vitest";
import type { GuestOverview } from "../guests/guest-overview.js";
import type { AdminSnapshot, LedgerEntry } from "../types.js";
import { campaignResults, canReceiveGift, giftAudience, giftId, mailtoFor, outreachGroups, suggestedMessage } from "./outreach.js";

const now = new Date(2026, 11, 26, 18);
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

function guest(id: string, kind: "quiet" | "one-away" | "reward-ready" | undefined, changes: Partial<GuestOverview> = {}): GuestOverview {
  return {
    member: { member: { member_id: id, status: "active", joined_at: daysAgo(90) } },
    name: id, email: `${id}@example.test`, marketingConsent: true, visits: 5, ready: [],
    ...(kind ? { attention: { kind, reason: "" } } : {}),
    ...changes
  } as GuestOverview;
}

describe("outreachGroups", () => {
  it("offers an email only for guests who agreed and have an address", () => {
    const { email: _none, ...noEmail } = guest("d", "quiet");
    const [group] = outreachGroups([
      guest("a", "quiet"), guest("b", "quiet", { marketingConsent: false }),
      { ...guest("c", "quiet"), marketingConsent: undefined } as unknown as GuestOverview, noEmail, guest("e", undefined)
    ]);
    expect(group!.kind).toBe("quiet");
    expect(group!.guests.map(({ name }) => name)).toEqual(["a", "b", "c", "d"]);
    expect(group!.emails).toEqual(["a@example.test"]);
  });

  it("lists a shared address once", () => {
    expect(outreachGroups([guest("a", "quiet"), guest("b", "quiet", { email: "A@example.test" })])[0]!.emails).toEqual(["a@example.test"]);
  });

  it("respects a no from anyone sharing the address", () => {
    expect(outreachGroups([guest("a", "quiet"), guest("b", undefined, { email: "A@example.test", marketingConsent: false })])[0]!.emails).toEqual([]);
  });

  it("leaves out an address that could add someone else", () => {
    expect(outreachGroups([guest("a", "quiet", { email: "a@example.test, other@example.test" }), guest("b", "quiet", { email: "nonsense" })])[0]!.emails).toEqual([]);
  });

  it("leaves out groups with nobody in them", () => {
    expect(outreachGroups([guest("a", "one-away"), guest("b", undefined)]).map(({ kind }) => kind)).toEqual(["one-away"]);
  });
});

describe("suggestedMessage", () => {
  const next = { name: "Free half roll", have: 7, need: 8 };
  const emailed = (guests: GuestOverview[]) => suggestedMessage(outreachGroups(guests)[0]!, "Banjul Gimbap");

  it("names the reward when everyone in the group is close to the same one", () => {
    expect(emailed([guest("a", "one-away", { next }), guest("b", "one-away", { next })]).body).toContain("Free half roll");
  });

  it("stays general when rewards differ, so nobody is promised the wrong one", () => {
    const { body } = emailed([guest("a", "one-away", { next }), guest("b", "one-away", { next: { ...next, name: "Free soup" } })]);
    expect(body).not.toMatch(/half roll|soup/);
    expect(body).toContain("your next reward");
  });

  it("mentions a waiting reward to quiet guests only when all of them have it", () => {
    expect(emailed([guest("a", "quiet", { ready: ["Free half roll"] })]).body).toContain("Free half roll");
    expect(emailed([guest("a", "quiet", { ready: ["Free half roll"] }), guest("b", "quiet")]).body).not.toContain("Free half roll");
  });

  it("judges the promise by who will get the email, not the whole group", () => {
    const { body } = emailed([guest("a", "quiet", { ready: ["Free half roll"] }), guest("b", "quiet", { marketingConsent: false })]);
    expect(body).toContain("Free half roll");
  });

  it("signs with the restaurant and offers a way out", () => {
    const { body } = emailed([guest("a", "quiet")]);
    expect(body).toContain("Banjul Gimbap");
    expect(body).toMatch(/rather not/);
  });
});

describe("giftId", () => {
  it("is the same for the same reward on the same day, so a repeat cannot give twice", () => {
    expect(giftId("roll", new Date(2026, 11, 26, 9))).toBe(giftId("roll", new Date(2026, 11, 26, 23)));
    expect(giftId("roll", now)).not.toBe(giftId("soup", now));
    expect(giftId("roll", now)).not.toBe(giftId("roll", new Date(now.getTime() + 86_400_000)));
  });
});

describe("giftAudience", () => {
  it("keeps guests who got an earlier gift that day, but not one it failed for", () => {
    const data = {
      campaigns: { segments: [{ segment_id: "gift", member_ids: ["a", "b", "failed"] }] },
      issued_rewards: ["a", "b"].map((id) => ({ issued_reward_id: `gift:${id}`, member_id: id }))
    } as unknown as AdminSnapshot;
    expect(giftAudience("gift", [guest("b", "quiet"), guest("c", "quiet")], data)).toEqual(["a", "b", "c"]);
    expect(giftAudience("other", [guest("c", "quiet")], data)).toEqual(["c"]);
  });
});

describe("mailtoFor", () => {
  it("hides guests from each other and keeps the text intact", () => {
    const link = mailtoFor(["a+x@example.test", "b@example.test"], { subject: "Hi & hello", body: "Line 1\nLine 2" })!;
    expect(link.startsWith("mailto:?bcc=")).toBe(true);
    const query = new URLSearchParams(link.slice("mailto:?".length));
    expect(query.get("bcc")).toBe("a+x@example.test,b@example.test");
    expect(query.get("subject")).toBe("Hi & hello");
    expect(query.get("body")).toBe("Line 1\r\nLine 2");
  });

  it("gives no link when there is nobody to write to or too many for one", () => {
    const message = { subject: "Hi", body: "Hello" };
    expect(mailtoFor([], message)).toBeUndefined();
    expect(mailtoFor(Array.from({ length: 200 }, (_, index) => `guest-${index}@example.test`), message)).toBeUndefined();
  });
});

describe("canReceiveGift", () => {
  it("skips paused accounts and guests who already have something to use", () => {
    const paused = guest("c", "quiet");
    paused.member.member.status = "suspended";
    expect([guest("a", "quiet"), guest("b", "quiet", { ready: ["Free half roll"] }), paused].filter(canReceiveGift).map(({ name }) => name)).toEqual(["a"]);
  });
});

describe("campaignResults", () => {
  const visit = (member: string, days: number): LedgerEntry =>
    ({ entry_id: `${member}-${days}`, member_id: member, operation: "accrual", amount: 1, unit: "stamps", occurred_at: daysAgo(days), order_id: `${member}-${days}` });
  const outcome = (member_id: string, status: string, cohort = "targeted") => ({ member_id, status, cohort });

  it("counts who got it, who used it, and who has visited since", () => {
    const snapshot = {
      ledger: [visit("a", 1), visit("b", 9), visit("c", 1)],
      program: { currency: "USD", earning: { rate: { unit: "stamps" } }, rewards: [{ reward_id: "roll", name: "Free half roll" }] },
      issued_rewards: [
        { issued_reward_id: "camp:a", member_id: "a", reward_id: "roll", status: "redeemed", issued_at: daysAgo(5) },
        { issued_reward_id: "camp:b", member_id: "b", reward_id: "roll", status: "issued", issued_at: daysAgo(5) }
      ],
      customer_data: { profiles: [], events: [
        { event_id: "1", member_id: "a", type: "purchase", occurred_at: daysAgo(1), campaign_id: "camp", value_minor_units: 1200 }
      ] },
      campaigns: {
        segments: [{ segment_id: "s", name: "Gone quiet" }],
        campaigns: [{ campaign_id: "camp", name: "Hello again", reward_id: "roll", segment_id: "s", status: "completed", updated_at: daysAgo(5) }],
        runs: [
          { run_id: "2", campaign_id: "camp", completed_at: daysAgo(4), issued: 0, skipped: 3, failed: 0, holdout: 1, outcomes: [outcome("a", "skipped"), outcome("b", "skipped"), outcome("c", "skipped", "holdout")] },
          { run_id: "1", campaign_id: "camp", completed_at: daysAgo(5), issued: 2, skipped: 1, failed: 0, holdout: 1, outcomes: [outcome("a", "issued"), outcome("b", "issued"), outcome("c", "skipped", "holdout")] }
        ]
      }
    } as unknown as AdminSnapshot;
    expect(campaignResults(snapshot)).toMatchObject([
      { reward: "Free half roll", audience: "Gone quiet", got: 2, used: 1, back: 1, heldBack: 1, conversions: 1, value: 1200 }
    ]);
  });

  it("counts rewards guests can still use, so a campaign is not removed from under them", () => {
    const issued = (member_id: string, status: string, expires_at?: string) => ({ issued_reward_id: `camp:${member_id}`, member_id, reward_id: "roll", status, issued_at: daysAgo(40), ...(expires_at ? { expires_at } : {}) });
    const snapshot = {
      generated_at: now.toISOString(), ledger: [],
      program: { currency: "USD", earning: { rate: { unit: "stamps" } }, rewards: [] },
      issued_rewards: [issued("a", "redeemed"), issued("b", "issued", daysAgo(10)), issued("c", "issued", daysAgo(-10)), issued("d", "issued")],
      customer_data: { profiles: [], events: [] },
      campaigns: { segments: [], runs: [], campaigns: [{ campaign_id: "camp", name: "x", reward_id: "roll", segment_id: "s", status: "completed", updated_at: daysAgo(40) }] }
    } as unknown as AdminSnapshot;
    expect(campaignResults(snapshot)[0]).toMatchObject({ got: 4, used: 1, waiting: 2 });
  });
});
