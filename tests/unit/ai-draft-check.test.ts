import { describe, expect, it } from "vitest";
import {
  AI_GUEST_DRAFT_BODY_LIMIT,
  AI_GUEST_DRAFT_NOTICE,
  AI_PROMISE_RULE,
  draftGuestMessage,
  findGuestDraftProblem,
  guestDraftMentions,
  type GuestDraftInput
} from "@loyalty-interchange/server";
import { body, closeModelsAfterEach, facts, good, input, kindOf, model, sent } from "./ai-draft-kit.js";

closeModelsAfterEach();

const context = { restaurantName: "Harbor Noodle House", facts, otherRewardNames: [] as string[] };
const withNote = (ownerNote: string) => ({ ...context, ownerNote });

describe("draft check: ordinary drafts are accepted", () => {
  it.each([
    ["English, the facts only", "", good.body],
    ["English, a day and a time from the note", "Live music on Friday at 7", "Hi Dana,\n\nLive music on Friday at 7.\n\nWe would love to see you there."],
    ["English, an offer from the note in other words", "Offer a free dessert", "Hi Dana,\n\nEnjoy a free dessert."],
    ["English, nothing promised", "", "Hi Dana,\n\nYour table is waiting."],
    ["English, a percentage from the note", "Give them 10% off their next visit", "Enjoy 10% off your next visit."],
    ["English, a price from the note written another way", "Give them 5 dollars off", "Hi Dana, here is $5 off for you."],
    ["English, a date and a count from the note", "We reopen on March 9 with 3 new dishes", "Hi Dana, we reopen on March 9 with 3 new dishes."],
    ["English, a link the owner gave", "Ask them to book at harbor.example.test/book", "Hi Dana, book at harbor.example.test/book."],
    ["English, the owner's link with another scheme, case and slash", "Book at https://www.Harbor.example.test/book/", "Hi Dana, book at harbor.example.test/book."],
    ["English, times and sentence joins that look dotted", "We close at 7.30pm", "Hi Dana, see you soon.See you at ours before 7.30pm.Thanks, e.g. for coming."],
    ["English, amounts with a currency code from the note", "Give them EUR 41 or 5 USD", "Hi Dana, here is 41 EUR, or USD 5."],
    ["Korean, an amount in 만원 from the note", "3만원 할인해 주세요", "다나 님, 3만원 할인해 드립니다."],
    ["English, abbreviations and a missing space", "", "Hi Dana, we open at noon, not in the a.m. Come by St. Mark's soon.See you, and/or call us."],
    ["Korean, a day and a time from the note", "금요일 7시에 라이브 음악", "다나 님, 금요일 7시에 라이브 음악이 있습니다.\n\n꼭 들러 주세요."],
    ["Korean, an offer from the note", "무료 디저트를 드리세요", "다나 님, 무료 디저트를 즐기세요."],
    ["Korean, nothing promised", "", "다나 님, 테이블이 기다리고 있습니다."],
    ["Korean, a percentage from the note", "다음 방문 때 10% 할인해 주세요", "다음 방문 때 10% 할인해 드립니다."],
    ["Korean, a price from the note", "5,000원 쿠폰을 드리세요", "다나 님, 5000원 쿠폰을 드립니다."],
    ["Spanish, a day and a time from the note", "Música en vivo el viernes a las 7", "Hola Dana:\n\nMúsica en vivo el viernes a las 7.\n\nTe esperamos."],
    ["Spanish, an offer from the note", "Ofrece un postre gratis", "Hola Dana, disfruta de un postre gratis."],
    ["Spanish, nothing promised", "", "Hola Dana, tu mesa te espera."],
    ["Spanish, a percentage from the note", "Dales un 10% de descuento en su próxima visita", "Disfruta de un 10% de descuento en tu próxima visita."]
  ])("%s", (_label, note, text) => {
    expect(findGuestDraftProblem(body(text), withNote(note))).toBeUndefined();
  });

  it("accepts the facts as numbers, and digits inside the owner's own names", () => {
    const named = { otherRewardNames: [], restaurantName: "Cafe 21", facts: { ...facts, reward: { name: "2 for 1 Ramen", remaining: 1, unit: "visits" as const } } };
    expect(findGuestDraftProblem(body("Hi Dana, 9 visits so far and 41 days since the last. 1 more for your 2 for 1 Ramen at Cafe 21."), named)).toBeUndefined();
  });
});

describe("draft check: what code can decide is refused in any language", () => {
  it.each([
    ["English, a percentage", "", "Hi Dana, take 20% off."],
    ["English, a price", "", "Hi Dana, here is $5 for you."],
    ["English, a price that borrows a count from the facts", "", "Hi Dana, here are 41 euros to spend."],
    ["English, a percentage that borrows a time from the note", "Live music on Friday at 7", "Hi Dana, 7% off on Friday."],
    ["English, a count that is not a fact", "", "Hi Dana, you have visited 12 times."],
    ["English, full-width digits", "", "Hi Dana, take ２０％ off."],
    ["English, digits split by an invisible character", "", "Hi Dana, take 2\u200b0% off."],
    ["Arabic-Indic digits", "", "Hi Dana, take ٢٠٪ off."],
    ["English, a link", "", "Hi Dana, book at https://example.test/book"],
    ["English, a bare domain with a path", "", "Hi Dana, book at evil.example/x."],
    ["English, a short link", "", "Hi Dana, see bit.ly/abc"],
    ["English, a bare domain", "", "Hi Dana, see www.example.test or example.test today."],
    ["English, an email address", "", "Hi Dana, write to hello@example.test"],
    ["English, a link other than the owner's", "Ask them to book at harbor.example.test/book", "Hi Dana, book at harbor.example.test/win."],
    ["English, a link that is only part of the owner's", "Ask them to book at harbor.example.test/book", "Hi Dana, book at bor.example.test/book or harbor.example.test/bo."],
    ["a link that is only part of the note's", "See notexample.com/menu", "Hi Dana, see example.com."],
    ["a capitalised domain", "", "Hi Dana, see Evil.com for more."],
    ["a shouted domain", "", "Hi Dana, see EVIL.COM"],
    ["a domain with a query", "", "Hi Dana, see Evil.Com?x"],
    ["a domain with a port", "", "Hi Dana, see Evil.Com:8080"],
    ["a domain in brackets", "", "Hi Dana, see (evil.com)"],
    ["a domain after a colon", "", "Hi Dana, see:evil.com"],
    ["an email address with a capitalised domain", "", "Hi Dana, write to hello@Example.Test"],
    ["a currency code after a fact", "", "Hi Dana, here is 41 EUR."],
    ["a currency code before a fact", "", "Hi Dana, here is EUR 41."],
    ["an amount in 만원 that borrows a fact", "", "다나 님, 41만원을 드립니다."],
    ["a percentage split by a control character", "", "Hi Dana, take 41\u0007% off."],
    ["a percentage split by a variation selector", "", "Hi Dana, take 41\uFE0F% off."],
    ["a price split by a control character", "", "Hi Dana, here is $\u00079 off."],
    ["a price split by a combining mark", "", "Hi Dana, here is $\u03019 off."],
    ["a link split by a control character", "", "Hi Dana, see evil.\u0007example/x."],
    ["Korean, a percentage", "", "다나 님, 20% 할인해 드립니다."],
    ["Korean, a price", "", "다나 님, 5,000원 쿠폰을 드립니다."],
    ["Korean, a price that borrows a count from the facts", "", "다나 님, 41유로를 드립니다."],
    ["Korean, a link", "", "다나 님, 예약은 evil.example/x 에서 하세요."],
    ["Spanish, a percentage", "", "Hola Dana, tienes un 20% de descuento."],
    ["Spanish, a price", "", "Hola Dana, te regalamos 5 euros."],
    ["Spanish, a percentage in words", "Música en vivo el viernes a las 7", "Hola Dana, un 7 por ciento de descuento el viernes."],
    ["Spanish, a link", "", "Hola Dana, reserva en evil.example/x."],
    ["a square-bracket blank", "", "Hi [First Name], come back soon."],
    ["a curly blank", "", "Hi {{first_name}}, come back soon."],
    ["a template variable", "", "Hi ${name}, come back soon."],
    ["a shouted blank", "", "Hi FIRSTNAME, come back soon."]
  ])("%s", (_label, note, text) => {
    expect(findGuestDraftProblem(body(text), withNote(note))?.kind).toBe("draft_rejected");
  });

  it("refuses in the subject line too", () => {
    expect(findGuestDraftProblem({ subject: "20% off for Dana", body: good.body }, context)?.kind).toBe("draft_rejected");
  });

  it("refuses a reward the facts do not show for this guest, when it is told the other rewards", () => {
    const others = { ...context, otherRewardNames: ["Free Ramen", "VIP"] };
    expect(findGuestDraftProblem(body("Hi Dana, your Free Ramen is close."), others)?.kind).toBe("draft_rejected");
    expect(findGuestDraftProblem(body("Hi Dana, your Free Coffee is close. Vipers welcome."), others)).toBeUndefined();
    expect(findGuestDraftProblem(body("Hi Dana, your Free Ramen is close."), { ...others, ownerNote: "Tell them about the free ramen too" })).toBeUndefined();
  });

  it("refuses an overlong or empty draft before reading it", () => {
    expect(findGuestDraftProblem(body("9".repeat(AI_GUEST_DRAFT_BODY_LIMIT + 1)), context)?.kind).toBe("draft_rejected");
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
      expect(await kindOf(draftGuestMessage(refused.provider, { ...input, onlyPromiseFromFacts }))).toBe("draft_rejected");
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
    expect(await kindOf(draftGuestMessage(provider, { ...input, otherRewardNames: ["Gold Dinner"] }))).toBe("draft_rejected");
    expect(JSON.stringify(server.bodies())).not.toContain("Gold Dinner");
  });
});
