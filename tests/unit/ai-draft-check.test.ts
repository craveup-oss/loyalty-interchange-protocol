import { describe, expect, it } from "vitest";
import { AI_GUEST_DRAFT_BODY_LIMIT, AI_GUEST_DRAFT_NOTICE, findGuestDraftProblem, guestDraftMentions } from "../../packages/server/src/ai/draft-check.js";
import { draftGuestMessage, type GuestDraftInput } from "../../packages/server/src/ai/guest-draft.js";
import { AI_PROMISE_RULE } from "../../packages/server/src/ai/guidance.js";
import { body, closeModelsAfterEach, facts, good, input, kindOf, model, sent } from "./ai-draft-kit.js";

closeModelsAfterEach();

const context = { restaurantName: "Harbor Noodle House", facts, otherRewardNames: [] as string[] };

describe("draft check: beyond the table", () => {
  it("reads the subject line too, and says what was wrong", () => {
    expect(findGuestDraftProblem({ subject: "20% off for Dana", body: good.body }, context)?.kind).toBe("draft_number");
    expect(findGuestDraftProblem({ subject: "See evil.com", body: good.body }, context)?.kind).toBe("draft_link");
  });

  it("lets another reward be named when the owner's note names it", () => {
    const others = { ...context, otherRewardNames: ["Free Ramen"] };
    expect(findGuestDraftProblem(body("Hi Dana, your Free Ramen is close."), others)?.kind).toBe("draft_other_reward");
    expect(findGuestDraftProblem(body("Hi Dana, your Free Ramen is close."), { ...others, ownerNote: "Tell them about the free ramen too" })).toBeUndefined();
  });

  it("allows the amount inside the guest's own reward name, and nothing built on it", () => {
    const five = { ...context, facts: { ...facts, reward: { name: "$5 Off", remaining: 1, unit: "visits" as const } } };
    expect(findGuestDraftProblem(body("Hi Dana, 1 more visit for your $5 Off."), five)).toBeUndefined();
    expect(findGuestDraftProblem(body("Hi Dana, here is $5 now."), five)?.kind).toBe("draft_number");
  });

  it("refuses an overlong or empty draft before reading it", () => {
    expect(findGuestDraftProblem(body("9".repeat(AI_GUEST_DRAFT_BODY_LIMIT + 1)), context)?.kind).toBe("draft_too_long");
    expect(findGuestDraftProblem(body(" \u200e\n"), context)?.kind).toBe("malformed");
    expect(findGuestDraftProblem({ subject: "\u0007", body: good.body }, context)?.kind).toBe("malformed");
  });
});

describe("draft check: words are only ever a notice", () => {
  it.each([
    ["Hi Dana, here are twenty euros to spend.", ["twenty euros"]],
    ["Hi Dana, a hundred euros are yours.", ["a hundred euros"]],
    ["Hi Dana, a f\u200bree dessert is yours.", ["free"]],
    ["Hi Dana, nachos at zero charge on Friday.", ["zero charge", "friday"]],
    ["Hi Dana, half price ramen this weekend. It expires tomorrow.", ["half price", "this weekend", "expires", "tomorrow"]],
    ["Hi Dana, your reward is ready. Come and claim it.", ["is ready", "claim"]]
  ])("accepts and lists what it noticed in: %s", (text, mentions) => {
    expect(findGuestDraftProblem(body(text), context)).toBeUndefined();
    expect(guestDraftMentions(body(text), context)).toEqual(mentions);
  });

  it("does not list the owner's own names, and lists nothing for wording it does not know", () => {
    expect(guestDraftMentions(good, context)).toEqual([]);
    expect(guestDraftMentions(body("다나 님, 무료 디저트를 드립니다. Te regalamos veinte euros."), context)).toEqual([]);
  });
});

describe("guest draft result", () => {
  const noted = (note: string, extra: Partial<GuestDraftInput> = {}): typeof input => ({ ...input, ...extra, reason: { kind: "owner_note", note } });

  it("carries the same fixed sentence whether or not anything was noticed", async () => {
    const plain = await model(good);
    const offer = await model(body("Hi Dana, enjoy a free dessert on Friday."));
    const quiet = await draftGuestMessage(plain.provider, input);
    const loud = await draftGuestMessage(offer.provider, noted("Offer a free dessert on Friday"));
    expect(quiet.mentions).toEqual([]);
    expect(loud.mentions).toEqual(["free", "friday"]);
    expect(quiet.notice).toBe(AI_GUEST_DRAFT_NOTICE);
    expect(loud.notice).toBe(AI_GUEST_DRAFT_NOTICE);
    expect(AI_GUEST_DRAFT_NOTICE).toMatch(/^Read this before sending\./);
    expect(AI_GUEST_DRAFT_NOTICE).toContain("only some");
    expect(Object.keys(quiet).sort()).toEqual(["body", "facts", "mentions", "notice", "subject"]);
  });

  it("uses the owner's switch for what the model is asked, and runs the same check on or off", async () => {
    const invented = body("Hi Dana, take 20% off.");
    for (const onlyPromiseFromFacts of [true, false]) {
      const worded = await model(body("Hi Dana, a free dessert is yours."));
      const draft = await draftGuestMessage(worded.provider, { ...input, onlyPromiseFromFacts });
      expect(draft.mentions).toEqual(["free"]);
      expect(draft.notice).toBe(AI_GUEST_DRAFT_NOTICE);
      expect(sent(worded.server).system.includes(AI_PROMISE_RULE)).toBe(onlyPromiseFromFacts);
      const refused = await model(invented);
      expect(await kindOf(draftGuestMessage(refused.provider, { ...input, onlyPromiseFromFacts }))).toBe("draft_number");
      expect(refused.server.bodies()).toHaveLength(2);
    }
  });

  it("takes hidden layout characters out of what it returns, keeping line breaks and joiners", async () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    const { provider } = await model({ subject: "Hello\u202E Dana\u2028again\u0007", body: `Hi Dana,\r\n\r\nSee you\u2029soon \u200Fat ours\u0000. ${family}` });
    const draft = await draftGuestMessage(provider, input);
    expect(draft.subject).toBe("Hello Dana again");
    expect(draft.body.startsWith(`Hi Dana,\n\nSee you\nsoon at ours. ${family}\n\n`)).toBe(true);
  });

  it("passes the programme's other rewards to the check and never to the model", async () => {
    const { server, provider } = await model(body("Hi Dana, your Gold Dinner is close."));
    expect(await kindOf(draftGuestMessage(provider, { ...input, otherRewardNames: ["Gold Dinner"] }))).toBe("draft_other_reward");
    expect(JSON.stringify(server.bodies())).not.toContain("Gold Dinner");
  });
});
