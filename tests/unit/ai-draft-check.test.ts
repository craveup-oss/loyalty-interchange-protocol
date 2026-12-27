import { describe, expect, it } from "vitest";
import { AI_LOCKED_RULES, AI_PROMISE_RULE, draftGuestMessage, findGuestDraftProblem, type GuestDraftFacts } from "@loyalty-interchange/server";
import { body, closeModelsAfterEach, facts, good, input, model, sent } from "./ai-draft-kit.js";

closeModelsAfterEach();

describe("draft check", () => {
  const context = { restaurantName: "Harbor Noodle House", facts };

  it.each([
    good.body,
    "Hi Dana,\n\nFeel free to drop in any time. Your Free Coffee is 1 visit away.\n\nUntil next time,\nHarbor Noodle House",
    "Hi Dana, it has been 41 days since your last visit. You can count on us to keep your seat warm. Treat yourself to a bowl soon.",
    "Dana, your 9th visit made our week. One more and the Free Coffee is yours to enjoy."
  ])("accepts a draft that sticks to the facts: %s", (text) => {
    expect(findGuestDraftProblem(body(text), context)).toBeUndefined();
  });

  it.each([
    ["an unfilled square-bracket placeholder", "Hi [First Name], come back soon."],
    ["an unfilled curly placeholder", "Hi {{first_name}}, come back soon."],
    ["a template variable", "Hi ${name}, come back soon."],
    ["a shouted placeholder", "Hi FIRSTNAME, come back soon."],
    ["markup", "Hi Dana, **come back** soon."],
    ["an HTML tag", "Hi Dana,<br>come back soon."],
    ["a link", "Hi Dana, book at https://example.test/book"],
    ["an email address", "Hi Dana, write to hello@example.test"],
    ["a number that is not a fact", "Hi Dana, you have visited 12 times."],
    ["a percentage", "Hi Dana, take 9% off."],
    ["a price", "Hi Dana, bowls are $9 now."],
    ["a free item that is not the reward", "Hi Dana, a free dessert is on the menu for you."],
    ["something on the house", "Hi Dana, your next drink is on the house."],
    ["a discount", "Hi Dana, we have a discount for you."],
    ["a coupon", "Hi Dana, here is a coupon."],
    ["a gift", "Hi Dana, we have a small gift for you."],
    ["double points", "Hi Dana, earn double points on your Free Coffee card."],
    ["an unnamed treat", "Hi Dana, a little treat is waiting."],
    ["a weekday", "Hi Dana, see you on Friday."],
    ["a deadline", "Hi Dana, your Free Coffee expires soon."],
    ["a time limit", "Hi Dana, this week only."],
    ["a calendar date", "Hi Dana, join us on March 9."],
    ["a reward said to be ready when it is not", "Hi Dana, your Free Coffee is ready. Come and claim it."]
  ])("rejects %s", (_label, text) => {
    expect(findGuestDraftProblem(body(text), context)).toBeDefined();
  });

  it("rejects an offer in the subject line too", () => {
    expect(findGuestDraftProblem({ subject: "Free ramen for Dana", body: good.body }, context)).toBeDefined();
  });

  it("rejects any talk of rewards when the facts have none, and unnamed rewards when they do", () => {
    const noReward = { restaurantName: "Harbor Noodle House", facts: { firstName: "Dana", daysSinceLastVisit: 41 } };
    expect(findGuestDraftProblem(body("Hi Dana, it has been 41 days. We miss you."), noReward)).toBeUndefined();
    expect(findGuestDraftProblem(body("Hi Dana, a reward is waiting for you."), noReward)).toBeDefined();
    expect(findGuestDraftProblem(body("Hi Dana, you are close to earning something."), noReward)).toBeDefined();
    expect(findGuestDraftProblem(body("Hi Dana, you are 1 visit from your next reward."), context)).toBeDefined();
  });

  it("lets a waiting reward be called ready", () => {
    const waiting = { restaurantName: "Harbor Noodle House", facts: { ...facts, reward: { name: "Free Coffee", remaining: 0, unit: "visits" as const } } };
    expect(findGuestDraftProblem(body("Hi Dana, your Free Coffee is ready. Mention it next time you order."), waiting)).toBeUndefined();
  });

  it("rejects an empty, multi-line or oversized answer", () => {
    expect(findGuestDraftProblem({ subject: " ", body: good.body }, context)).toBeDefined();
    expect(findGuestDraftProblem({ subject: "Hello", body: "" }, context)).toBeDefined();
    expect(findGuestDraftProblem({ subject: "Hello\nBcc: someone", body: good.body }, context)).toBeDefined();
    expect(findGuestDraftProblem({ subject: "s".repeat(121), body: good.body }, context)).toBeDefined();
    expect(findGuestDraftProblem({ subject: "Hello", body: "b".repeat(1501) }, context)).toBeDefined();
  });

  it.each([
    ["Tom", "Hi Tom, see you tomorrow."],
    ["Sun", "Hi Sun, see you on Sunday."],
    ["Di", "Hi Di, we have a discount for you."],
    ["Al", "Hi Al, we have a deal for you."],
    ["Fri", "Hi Fri, come by Friday."],
    ["Ed", "Hi Ed, your Free Coffee is ready to be redeemed."]
  ])("does not let the guest's name %s hide an offer or a day inside another word", (firstName, text) => {
    expect(findGuestDraftProblem(body(text), { restaurantName: "Harbor Noodle House", facts: { ...facts, firstName } })).toBeDefined();
  });

  it("only takes out the restaurant's and the reward's name as whole words", () => {
    const short = { restaurantName: "Di", facts: { firstName: "Dana", reward: { name: "Tea", remaining: 0, unit: "visits" as const } } };
    expect(findGuestDraftProblem(body("Hi Dana, we have a discount for you at Di."), short)).toBeDefined();
    expect(findGuestDraftProblem(body("Hi Dana, your Tea is ready, and so is a treat."), short)).toBeDefined();
    expect(findGuestDraftProblem(body("Hi Dana, your Tea is ready at Di."), short)).toBeUndefined();
  });

  it.each([
    "Hi Dana, take ten dollars off your next bowl.",
    "Hi Dana, a few bucks off is waiting.",
    "Hi Dana, save on your next visit.",
    "Hi Dana, we have a special for you.",
    "Hi Dana, ask about our specials.",
    "Hi Dana, money off your next order.",
    "Hi Dana, your next bowl is half the usual cost.",
    "Hi Dana, lower prices are here.",
    "Hi Dana, we will take care of your next meal.",
    "Hi Dana, your next bowl is at no cost.",
    "Hi Dana, bring a friend and their bowl is covered.",
    "Hi Dana, come by before the end of the month.",
    "Hi Dana, come by while it lasts."
  ])("rejects an offer that is spelled out in words: %s", (text) => {
    expect(findGuestDraftProblem(body(text), context)).toBeDefined();
  });

  it("still lets the restaurant say a guest is special", () => {
    expect(findGuestDraftProblem(body("Hi Dana, you are a special part of Harbor Noodle House."), context)).toBeUndefined();
  });

  it("does not mistake the restaurant's or the guest's own name for an offer or a date", () => {
    const named = { restaurantName: "Free Bird Cafe 22", facts: { firstName: "April", visitCount: 3 } };
    expect(findGuestDraftProblem({ subject: "Hello April", body: "Hi April, thanks for 3 visits to Free Bird Cafe 22." }, named)).toBeUndefined();
  });
});

describe("the owner's own offer", () => {
  const quiet: GuestDraftFacts = { firstName: "Dana", visitCount: 12, daysSinceLastVisit: 41 };
  const withNote = (note: string, given: GuestDraftFacts = quiet) => ({ restaurantName: "Harbor Noodle House", facts: given, ownerNote: note });

  it.each([
    ["10% off your next bowl.", "Hi Dana, it has been 41 days. Come back and take 10% off your next bowl."],
    ["Free dessert this Friday with any main.", "Hi Dana, we would love to see you: free dessert this Friday with any main."],
    ["$5 off for regulars until the end of the month", "Hi Dana, regulars get $5 off until the end of the month. See you soon."],
    ["Mention the new patio. No offers.", "Hi Dana, the new patio is open and we would love to see you."]
  ])("lets an offer the owner typed for this message through as written: %s", (note, text) => {
    expect(findGuestDraftProblem(body(text), withNote(note))).toBeUndefined();
  });

  it.each([
    ["a percentage built from a fact number", "Hi Dana, take 12% off your next bowl."],
    ["the offer's number used as a visit count", "Hi Dana, you have visited 10 times. Take 10% off your next bowl."],
    ["a different amount", "Hi Dana, take 20% off your next bowl."],
    ["the amount turned into money", "Hi Dana, take $10 off your next bowl."],
    ["a second offer beside the owner's", "Hi Dana, take 10% off your next bowl, plus a free drink."],
    ["an invented deadline", "Hi Dana, take 10% off your next bowl, this week only."]
  ])("rejects %s when the note says 10%% off", (_label, text) => {
    expect(findGuestDraftProblem(body(text), withNote("10% off your next bowl."))).toMatchObject({ kind: "draft_rejected" });
  });

  it("rejects a day the owner did not name", () => {
    const friday = withNote("Free dessert this Friday.");
    expect(findGuestDraftProblem(body("Hi Dana, free dessert this Friday and Saturday."), friday)).toMatchObject({ kind: "draft_rejected" });
    expect(findGuestDraftProblem(body("Hi Dana, free dessert this Friday."), friday)).toBeUndefined();
  });

  it("rejects a second, invented item named beside the owner's offer", () => {
    const friday = withNote("Free dessert this Friday.");
    for (const text of [
      "Hi Dana, enjoy a free dessert this Friday, and a glass of wine too.",
      "Hi Dana, a free dessert and appetizer are yours this Friday.",
      "Hi Dana, free dessert this Friday. A bottle of wine comes with it."
    ]) {
      expect(findGuestDraftProblem(body(text), friday), text).toMatchObject({ kind: "draft_rejected" });
    }
  });

  it("says the offer was changed when the draft leaves it out or rewords it", () => {
    const note = withNote("20% off this Friday.");
    for (const text of ["Hi Dana, it has been 41 days. We would love to see you.", "Hi Dana, come by for 20% off.", "Hi Dana, see you this Friday."]) {
      expect(findGuestDraftProblem(body(text), note), text).toMatchObject({ kind: "offer_changed" });
    }
    const problem = findGuestDraftProblem(body("Hi Dana, we would love to see you."), note);
    expect(problem?.problem).toContain("20%");
    expect(problem?.problem).toContain("friday");
  });

  it("reads an everyday phrase such as \"don't miss\" as part of the offer, not as ruling it out", () => {
    const note = withNote("Don't miss 10% off this Friday.");
    expect(findGuestDraftProblem(body("Hi Dana, don't miss 10% off this Friday."), note)).toBeUndefined();
    expect(findGuestDraftProblem(body("Hi Dana, we would love to see you."), note)).toMatchObject({ kind: "offer_changed" });
  });

  it.each([
    "No need to offer 10% off.",
    "No need to give them 10% off.",
    "No need to include 10% off this time.",
    "No need to promise 10% off.",
    "No need to wait for 10% off.",
    "Don't wait for 10% off.",
    "That is why not offering 10% off is right for us."
  ])("reads \"%s\" as ruling the offer out: no permission, and nothing the draft must carry", (text) => {
    const note = withNote(text);
    expect(findGuestDraftProblem(body("Hi Dana, it has been 41 days. We would love to see you."), note)).toBeUndefined();
    expect(findGuestDraftProblem(body("Hi Dana, come by for 10% off."), note)).toMatchObject({ kind: "draft_rejected" });
  });

  it("does not take \"no need to mention the free dessert\" as permission to offer one", () => {
    const note = withNote("No need to mention the free dessert.");
    expect(findGuestDraftProblem(body("Hi Dana, it has been 41 days. We would love to see you."), note)).toBeUndefined();
    expect(findGuestDraftProblem(body("Hi Dana, a free dessert is on the menu for you."), note)).toMatchObject({ kind: "draft_rejected" });
  });

  it.each([
    ["No need to book, 10% off is yours.", "Hi Dana, come by for 10% off."],
    ["Don't forget to mention 10% off.", "Hi Dana, come by for 10% off."],
    ["Do not forget to include 10% off.", "Hi Dana, come by for 10% off."],
    ["Do not miss 10% off.", "Hi Dana, come by for 10% off."],
    ["Don't wait to give them 10% off.", "Hi Dana, come by for 10% off."],
    ["We can't wait to give you 10% off.", "Hi Dana, come by for 10% off."],
    ["We cannot wait to give you 10% off.", "Hi Dana, come by for 10% off."],
    ["Why not offer 10% off?", "Hi Dana, here is our offer: 10% off."],
    ["Not only a visit: promise 10% off.", "Hi Dana, come by for 10% off."],
    ["Give them 10% off, no catch.", "Hi Dana, come by for 10% off."],
    ["Give them 10% off, no strings.", "Hi Dana, come by for 10% off."]
  ])("still reads \"%s\" as permission, and as something the draft must carry", (text, draft) => {
    const note = withNote(text);
    expect(findGuestDraftProblem(body(draft), note)).toBeUndefined();
    expect(findGuestDraftProblem(body("Hi Dana, we would love to see you."), note)).toMatchObject({ kind: "offer_changed" });
  });

  it("still lets \"No need to book, your free dessert is waiting\" permit the free dessert", () => {
    const note = withNote("No need to book, your free dessert is waiting.");
    expect(findGuestDraftProblem(body("Hi Dana, your free dessert is here for you."), note)).toBeUndefined();
    expect(findGuestDraftProblem(body("Hi Dana, we would love to see you."), note)).toMatchObject({ kind: "offer_changed" });
  });

  it("does not take a thing the owner ruled out as permission to offer it", () => {
    const note = withNote("Invite them back. Do not mention any discount.");
    expect(findGuestDraftProblem(body("Hi Dana, it has been 41 days. We would love to see you."), note)).toBeUndefined();
    expect(findGuestDraftProblem(body("Hi Dana, we have a discount for you."), note)).toMatchObject({ kind: "draft_rejected" });
  });

  it("drafts with the owner's offer end to end, and reports a changed offer in plain words", async () => {
    const reason = { kind: "owner_note", note: "10% off your next bowl." } as const;
    const kept = await model({ subject: "Come back soon, Dana", body: "Hi Dana,\n\nIt has been 41 days. Come back and take 10% off your next bowl.\n\nHarbor Noodle House" });
    const draft = await draftGuestMessage(kept.provider, { ...input, facts: quiet, reason });
    expect(draft.body).toContain("10% off your next bowl");
    expect(sent(kept.server).system).toContain("owner's own words");

    const dropped = await model({ subject: "Come back soon, Dana", body: "Hi Dana,\n\nIt has been 41 days. We would love to see you.\n\nHarbor Noodle House" });
    await expect(draftGuestMessage(dropped.provider, { ...input, facts: quiet, reason })).rejects.toMatchObject({
      kind: "offer_changed",
      message: "The draft changed or left out the offer in your note, so it was thrown away. Try again, or write the message yourself."
    });
    expect(dropped.server.requests).toHaveLength(2);
    expect(sent(dropped.server, 1).prompt).toContain("10%");
  });
});

describe("an invented item beside the real reward", () => {
  const context = { restaurantName: "Harbor Noodle House", facts: { ...facts, reward: { name: "Free Coffee", remaining: 2, unit: "visits" as const } } };
  const waiting = { restaurantName: "Harbor Noodle House", facts: { ...facts, reward: { name: "Free Coffee", remaining: 0, unit: "visits" as const } } };
  const points = { restaurantName: "Harbor Noodle House", facts: { firstName: "Dana", reward: { name: "Free Coffee", remaining: 40, unit: "points" as const } } };

  it.each([
    "Hi Dana, you are just 2 visits away from your Free Coffee and a slice of cake.",
    "Hi Dana, 2 more visits and the Free Coffee, plus a pastry, is yours.",
    "Hi Dana, your Free Coffee and dessert are 2 visits away.",
    "Hi Dana, you are 2 visits away from your Free Coffee. A cookie comes with it.",
    "Hi Dana, 2 more visits gets you a Free Coffee and more.",
    "Hi Dana, 2 visits to go for your Free Coffee, with a surprise on top.",
    "Hi Dana, a slice of cake is on its way. You're 2 visits from your Free Coffee.",
    "Hi Dana, 2 more visits and you get a Free Coffee. Bring a friend and they get one too.",
    "Hi Dana, your Free Coffee comes with a cookie after 2 more visits."
  ])("rejects: %s", (text) => {
    expect(findGuestDraftProblem(body(text), context)).toMatchObject({ kind: "draft_rejected" });
  });

  it.each([
    "Hi Dana, you're just 2 visits away from your Free Coffee.",
    "Hi Dana, only 2 more visits until your Free Coffee!",
    "Two more visits and the Free Coffee is yours, Dana.",
    "Come see us 2 more times and your Free Coffee is on its way.",
    "Hi Dana, you're so close: just 2 more visits and your Free Coffee is yours!",
    "Dana, we'd love to make you that Free Coffee. Just 2 visits to go.",
    "Hi Dana,\n\nYou have visited us 9 times, and your Free Coffee is only 2 visits away. We hope to see you soon.\n\nWarmly,\nHarbor Noodle House",
    "Hello Dana, thank you for being a regular. You need 2 more visits to earn your Free Coffee, and we can't wait to see you again."
  ])("accepts a natural, correct sentence about a reward that is close: %s", (text) => {
    expect(findGuestDraftProblem(body(text), context)).toBeUndefined();
  });

  it.each([
    "Hi Dana, your Free Coffee is ready and waiting for you.",
    "Hi Dana, your Free Coffee is waiting for you next time you stop by.",
    "Dana, you've earned a Free Coffee. Come in and enjoy it.",
    "Don't forget, Dana: your Free Coffee is here whenever you're ready.",
    "Hi Dana,\n\nGood news: you have a Free Coffee to use. Just mention it when you order.\n\nSee you soon,\nHarbor Noodle House"
  ])("accepts a natural, correct sentence about a reward that is waiting: %s", (text) => {
    expect(findGuestDraftProblem(body(text), waiting)).toBeUndefined();
  });

  it("accepts a reward counted in points", () => {
    expect(findGuestDraftProblem(body("Hi Dana, you're 40 points away from a Free Coffee."), points)).toBeUndefined();
  });

  it("rejects a count in words that is not in the facts", () => {
    expect(findGuestDraftProblem(body("Hi Dana, three more visits and the Free Coffee is yours."), context)).toMatchObject({ kind: "draft_rejected" });
    expect(findGuestDraftProblem(body("Hi Dana, it has been five weeks since we saw you."), { restaurantName: "Harbor Noodle House", facts: { firstName: "Dana" } })).toBeDefined();
  });

  it("still lets through an invented thing with no offer wording, in a paragraph of its own", () => {
    // Known limit, stated in the report: nothing here reads as a promise, so only the owner can catch it.
    const text = "Hi Dana, you are just 2 visits away from your Free Coffee.\n\nWe have a new pumpkin pie on the menu.";
    expect(findGuestDraftProblem(body(text), context)).toBeUndefined();
  });
});

describe("the promise switch", () => {
  const context = { restaurantName: "Harbor Noodle House", facts };

  it("is on unless the owner switched it off", () => {
    const offer = body("Hi Dana, a free dessert is on the menu for you.");
    expect(findGuestDraftProblem(offer, context)).toBeDefined();
    expect(findGuestDraftProblem(offer, { ...context, onlyPromiseFromFacts: true })).toBeDefined();
    expect(findGuestDraftProblem(offer, { ...context, onlyPromiseFromFacts: false })).toBeUndefined();
  });

  it("when off, still keeps facts, numbers and the reward accurate and the text clean", () => {
    const off = { ...context, onlyPromiseFromFacts: false };
    for (const text of [
      "Hi Dana, you have visited 12 times.",
      "Hi Dana, take 9% off.",
      "Hi Dana, your Free Coffee is ready. Come and claim it.",
      "Hi Dana, you are 1 visit from your next reward.",
      "Hi [First Name], come back soon.",
      "Hi Dana, book at https://example.test/book"
    ]) {
      expect(findGuestDraftProblem(body(text), off), text).toBeDefined();
    }
    expect(findGuestDraftProblem(body("Hi Dana, see you on Friday for a little treat."), off)).toBeUndefined();
  });

  it("leaves the promise rule out of the request and says the draft was not checked for promises", async () => {
    const { server, provider } = await model({ subject: "See you Friday, Dana", body: "Hi Dana,\n\nSee you on Friday for a little treat.\n\nHarbor Noodle House" });
    const draft = await draftGuestMessage(provider, { ...input, onlyPromiseFromFacts: false });
    expect(draft.promisesChecked).toBe(false);
    const { system } = sent(server);
    expect(system).not.toContain(AI_PROMISE_RULE);
    for (const rule of AI_LOCKED_RULES) expect(system).toContain(rule);
  });

  it("only reads English while it is on, so a draft in another language is not passed unchecked", async () => {
    const spanish = body("Hola Dana, te extrañamos. Han pasado 41 días desde tu última visita y queremos regalarte un postre gratis.");
    expect(findGuestDraftProblem(spanish, context)).toMatchObject({ kind: "draft_rejected", problem: expect.stringContaining("English") });
    expect(findGuestDraftProblem(spanish, { ...context, onlyPromiseFromFacts: false })).toBeUndefined();
    const { server, provider } = await model(good);
    await draftGuestMessage(provider, input);
    expect(sent(server).system).toContain("Write in English.");
  });
});
