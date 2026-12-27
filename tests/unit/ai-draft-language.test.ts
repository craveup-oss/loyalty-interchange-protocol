import { describe, expect, it } from "vitest";
import {
  AI_ERROR_MESSAGES,
  AI_PROMISE_CHECK_LIMITS,
  AI_PROMISES_UNCHECKED_MESSAGES,
  AI_PROMISE_RULE,
  draftGuestMessage,
  findGuestDraftProblem,
  reviewGuestDraft,
  type GuestDraftCheckContext,
  type GuestDraftFacts,
  type GuestDraftInput
} from "@loyalty-interchange/server";
import { body, closeModelsAfterEach, facts, good, input, kindOf, model, sent } from "./ai-draft-kit.js";

closeModelsAfterEach();

const context: GuestDraftCheckContext = { restaurantName: "Harbor Noodle House", facts };
const quiet: GuestDraftFacts = { firstName: "Dana", visitCount: 12, daysSinceLastVisit: 41 };
const withNote = (note: string): GuestDraftCheckContext => ({ restaurantName: "Harbor Noodle House", facts: quiet, ownerNote: note });
const noted = (note: string): GuestDraftInput => ({ ...input, facts: quiet, reason: { kind: "owner_note", note } });

const korean = { subject: "Dana 님, 보고 싶어요", body: "안녕하세요 Dana 님,\n\n마지막 방문 이후 41일이 지났어요. 금요일에 오시면 디저트를 무료로 드릴게요.\n\nHarbor Noodle House" };
const spanish = {
  subject: "Te echamos de menos, Dana",
  body: "Hola Dana,\n\nHan pasado 41 días desde tu última visita y queremos regalarte un postre gratis este viernes.\n\nUn abrazo,\nHarbor Noodle House"
};
const others: Array<[string, { subject: string; body: string }]> = [
  ["Korean", korean],
  ["Spanish", spanish],
  ["French", { subject: "Vous nous manquez, Dana", body: "Bonjour Dana,\n\nCela fait 41 jours depuis votre dernière visite. Nous vous offrons le dessert ce vendredi.\n\nHarbor Noodle House" }],
  ["German", { subject: "Wir vermissen dich, Dana", body: "Hi Dana,\n\nes ist 41 Tage her, seit du zuletzt bei uns warst. Am Freitag gibt es ein Dessert gratis, also komm bald vorbei.\n\nHarbor Noodle House" }],
  ["Dutch", { subject: "We missen je, Dana", body: "Hoi Dana,\n\nHet is al 41 dagen geleden sinds je laatste bezoek. Deze week is het toetje gratis en we zien je graag weer.\n\nHarbor Noodle House" }],
  ["Portuguese", { subject: "Sentimos sua falta, Dana", body: "Olá Dana,\n\nJá se passaram 41 dias desde a sua última visita. Na sexta a sobremesa é por nossa conta.\n\nHarbor Noodle House" }],
  ["Italian", { subject: "Ci manchi, Dana", body: "Ciao Dana,\n\nSono passati 41 giorni dalla tua ultima visita. Venerdì il dolce è in omaggio, come sempre per te.\n\nHarbor Noodle House" }],
  ["Japanese", { subject: "Danaさん、お元気ですか", body: "Danaさん、こんにちは。\n\n前回のご来店から41日が経ちました。金曜日はデザートを無料でお出しします。\n\nHarbor Noodle House" }],
  ["Vietnamese", { subject: "Chúng tôi nhớ bạn, Dana", body: "Chào Dana,\n\nĐã 41 ngày kể từ lần ghé thăm cuối của bạn. Thứ Sáu này món tráng miệng miễn phí.\n\nHarbor Noodle House" }],
  ["Russian", { subject: "Мы скучаем, Dana", body: "Здравствуйте, Dana!\n\nС вашего последнего визита прошел 41 день. В пятницу десерт бесплатно.\n\nHarbor Noodle House" }]
];

describe("which drafts the promise check can read", () => {
  it.each([
    ["the usual draft", good],
    ["a short draft", { subject: "See you soon, Dana", body: "Hi Dana, come back soon. We miss you." }],
    ["a draft with a sign-off", { subject: "Hello from Harbor Noodle House", body: "Hi Dana,\n\nIt has been 41 days since your last visit. Hope all is well!\n\nTake care,\nHarbor Noodle House" }]
  ])("reads %s in English", (_name, draft) => {
    expect(reviewGuestDraft(draft, context)).toEqual({ promises: "checked" });
  });

  it.each(others)("cannot read a draft in %s, and lets it through marked as not checked", (_language, draft) => {
    expect(reviewGuestDraft(draft, context)).toEqual({ promises: "draft_not_english" });
  });

  it.each([
    ["one Spanish sentence", "Hi Dana,\n\nIt has been 41 days since your last visit and we would love to see you again. Te regalamos un postre gratis este viernes.\n\nHarbor Noodle House"],
    ["one Spanish sentence that names the reward", "Hi Dana,\n\nYou are just 1 visit away from your Free Coffee. Con tu Free Coffee te regalamos un postre gratis.\n\nHarbor Noodle House"],
    ["one short Spanish sentence", "Hi Dana,\n\nIt has been 41 days since your last visit. Postre gratis mañana. We would love to see you again.\n\nHarbor Noodle House"],
    ["a few Korean words", "Hi Dana,\n\nIt has been 41 days since your last visit. 금요일 디저트 무료! We would love to see you again.\n\nHarbor Noodle House"],
    ["one Korean word the owner never typed", "Hi Dana,\n\nIt has been 41 days since your last visit. 무료! We would love to see you again.\n\nHarbor Noodle House"]
  ])("does not call an English draft checked when it holds %s", (_name, text) => {
    expect(reviewGuestDraft(body(text), context).promises).toBe("draft_not_english");
  });

  it("reads even a very short English draft, so a promise in it is still caught", () => {
    expect(reviewGuestDraft({ subject: "Hi Dana", body: "Free dessert for you!" }, context)).toMatchObject({ promises: "checked", problem: { kind: "draft_rejected" } });
  });

  it.each(["Hi Dana, a little treat is waiting.", "Hi Dana, earn double points on your Free Coffee card.", "Hi Dana, here is a coupon.", "Free dessert Friday!"])(
    "reads a terse English draft with a bare subject, and so still refuses its promise: %s",
    (text) => {
      expect(reviewGuestDraft({ subject: "Dana", body: text }, context)).toMatchObject({ promises: "checked", problem: { kind: "draft_rejected" } });
    }
  );

  it.each([
    ["a sign-off with a name", { subject: "We miss you, Dana", body: "Hi Dana,\n\nIt has been 41 days since your last visit. We would love to see you again.\n\nChef Marco" }],
    ["a subject that is the guest and a dish", { subject: "Ramen night, Dana", body: "Hi Dana, it has been 41 days since your last visit. We would love to see you again." }]
  ])("still reads an English draft with %s", (_name, draft) => {
    expect(reviewGuestDraft(draft, context)).toEqual({ promises: "checked" });
  });

  it("cannot read a draft with nothing in it but another script, even words the owner typed", () => {
    const draft = { subject: "비빔밥", body: "비빔밥 무료" };
    expect(reviewGuestDraft(draft, withNote("비빔밥 무료")).promises).toBe("draft_not_english");
  });

  it("still checks an English draft that names one dish from another language", () => {
    const back = "Hi Dana, it has been 41 days since your last visit. The DISH is back and we would love to see you again.";
    for (const dish of ["bún chả", "비빔밥", "crème brûlée"]) {
      const note = withNote(`Tell them the ${dish} is back.`);
      expect(reviewGuestDraft(body(back.replace("DISH", dish)), note), dish).toEqual({ promises: "checked" });
      const invented = reviewGuestDraft(body(`Hi Dana, the ${dish} is back, with a free dessert on the side.`), note);
      expect(invented, dish).toMatchObject({ promises: "checked", problem: { kind: "draft_rejected" } });
    }
    expect(reviewGuestDraft(body(back.replace("DISH", "pozole")), context)).toEqual({ promises: "checked" });
  });

  it("reads a short English note that holds a dish name in another script", () => {
    const note = withNote("Free 비빔밥 Friday");
    expect(reviewGuestDraft(body("Hi Dana, it is free 비빔밥 Friday. We would love to see you."), note)).toEqual({ promises: "checked" });
    expect(reviewGuestDraft(body("Hi Dana, it is free 비빔밥 Saturday. We would love to see you."), note)).toMatchObject({ promises: "checked", problem: { kind: "draft_rejected" } });
  });

  it.each(["10% de descuento este viernes", "금요일 디저트 무료", "Dessert offert ce vendredi, sans réservation", "Gratis Dessert am Freitag für alle", "Gratis toetje op vrijdag voor iedereen", "Dile a Dana que venga a comer"])(
    "cannot check against a note it cannot read: %s",
    (note) => {
      expect(reviewGuestDraft(body("Hi Dana, it has been 41 days since your last visit. We would love to see you again."), withNote(note))).toEqual({ promises: "note_not_english" });
    }
  );

  it("still holds an English draft to the reward's name and to whether it is ready when the note is one it cannot read", () => {
    const note = { ...context, ownerNote: "금요일에 꼭 오시라고 전해 주세요" };
    expect(reviewGuestDraft(body("Hi Dana, you are just 1 visit away from your Free Coffee. We would love to see you again."), note)).toEqual({ promises: "note_not_english" });
    expect(reviewGuestDraft(body("Hi Dana, your Free Coffee is ready. Come and claim it."), note)).toMatchObject({ promises: "note_not_english", problem: { kind: "draft_rejected", problem: expect.stringContaining("not reached") } });
    expect(reviewGuestDraft(body("Hi Dana, you are 1 visit away from your next reward."), note)).toMatchObject({ problem: { kind: "draft_rejected", problem: expect.stringContaining("exact name") } });
    expect(reviewGuestDraft(body("Hi Dana, a free dessert is on the menu for you."), note)).toEqual({ promises: "note_not_english" });
  });

  it.each(["No discounts.", "No 10% off.", "No freebies"])("still reads the short English note \"%s\" as ruling the offer out", (note) => {
    expect(reviewGuestDraft(body("Hi Dana, it has been 41 days since your last visit."), withNote(note))).toEqual({ promises: "checked" });
    expect(reviewGuestDraft(body("Hi Dana, come by for 10% off."), withNote(note))).toMatchObject({ promises: "checked", problem: { kind: "draft_rejected" } });
  });

  it.each(["10% off", "BOGO ramen", "Ramen special", "Double points all weekend long", "Tell Dana the patio is open again.", "Wish Dana a happy birthday", "Ask how her daughter's wedding went"])("reads the English note \"%s\"", (note) => {
    expect(reviewGuestDraft(body("Hi Dana, it has been 41 days since your last visit."), withNote(note)).promises).toBe("checked");
  });
});

describe("a draft the promise check cannot read", () => {
  it("is never refused for its language, with the switch on or off", () => {
    for (const [language, draft] of others) {
      expect(findGuestDraftProblem(draft, context), language).toBeUndefined();
      expect(findGuestDraftProblem(draft, { ...context, onlyPromiseFromFacts: false }), language).toBeUndefined();
    }
  });

  it.each([
    ["an English offer word inside a longer word", "Hola Dana, te extrañamos mucho. Han pasado 41 días desde tu última visita."],
    ["an English number word inside a longer word", "Hola Dana, teníamos ganas de verte. Han pasado 41 días desde tu última visita."],
    ["a word that is an English number", "Hola Dana, han pasado 41 días desde tu última visita. Ten un lindo día."],
    ["another word that is an English number", "Bonjour Dana, cela fait 41 jours. Notre pain est cuit au four chaque matin."],
    ["an English day word inside a longer word", "Hallo Dana, es ist 41 Tage her. Unser Maybach-Abend war schön, bis bald."]
  ])("is not refused for %s", (_name, text) => {
    expect(reviewGuestDraft({ subject: "Dana", body: text }, context)).toEqual({ promises: "draft_not_english" });
    expect(reviewGuestDraft({ subject: "Dana", body: text }, { ...context, onlyPromiseFromFacts: false })).toEqual({ promises: "switched_off" });
  });

  it.each([
    ["10% de desconto no jantar", { subject: "Sentimos sua falta, Dana", body: "Olá Dana, já se passaram 41 dias. Venha aproveitar 10% de desconto no jantar." }],
    ["No te pierdas el 10% de descuento", { subject: spanish.subject, body: "Hola Dana, han pasado 41 días. No te pierdas el 10% de descuento." }],
    ["10% no jantar", { subject: "Sentimos sua falta, Dana", body: "Olá Dana, já se passaram 41 dias. Venha aproveitar 10% no jantar." }]
  ])("takes the amount in the note \"%s\" as given, though an English \"no\" stands in it", (note, draft) => {
    expect(reviewGuestDraft(draft, withNote(note))).toEqual({ promises: "draft_not_english" });
    expect(reviewGuestDraft({ ...draft, body: draft.body.replace("10%", "15%") }, withNote(note))).toMatchObject({ problem: { kind: "draft_rejected" } });
  });

  it.each([
    ["Korean", { subject: korean.subject, body: "안녕하세요 Dana 님,\n\n마지막 방문 이후 41일이 지났어요. Free dessert on us this Friday!\n\nHarbor Noodle House" }],
    ["Spanish", { subject: spanish.subject, body: "Hola Dana,\n\nHan pasado 41 días desde tu última visita. Free dessert on us this Friday!\n\nUn abrazo,\nHarbor Noodle House" }]
  ])("is refused all the same for a promise in English words inside a %s draft", (_language, draft) => {
    expect(reviewGuestDraft(draft, context)).toMatchObject({ problem: { kind: "draft_rejected", problem: expect.stringContaining("offer") } });
    expect(reviewGuestDraft({ ...draft, body: draft.body.replace("Free dessert on us this Friday!", "See you on Friday!") }, context)).toMatchObject({ problem: { kind: "draft_rejected", problem: expect.stringContaining("day") } });
  });

  it("is held to the reward's name and to whether it is ready wherever English words say so", () => {
    const hola = (text: string) => ({ subject: spanish.subject, body: `Hola Dana, han pasado 41 días desde tu última visita. ${text}` });
    expect(reviewGuestDraft(hola("Your reward is ready."), context)).toMatchObject({ problem: { kind: "draft_rejected" } });
    expect(reviewGuestDraft(hola("Tu Free Coffee is ready."), context)).toMatchObject({ problem: { kind: "draft_rejected", problem: expect.stringContaining("not reached") } });
    expect(reviewGuestDraft(hola("Te falta 1 visita para tu Free Coffee."), context)).toEqual({ promises: "draft_not_english" });
    const french = { subject: "Vos points vous attendent, Dana", body: "Bonjour Dana, vos points vous attendent : encore 1 visite." };
    expect(reviewGuestDraft(french, { ...context, onlyPromiseFromFacts: false })).toMatchObject({ problem: { kind: "draft_rejected" } });
  });

  it.each([
    ["full-width digits in a Korean draft", { subject: korean.subject, body: "안녕하세요 Dana 님, 이번 주에 오시면 １０％ 할인해 드려요." }],
    ["Arabic-Indic digits and percent sign", { subject: "اشتقنا إليك يا Dana", body: "مرحبا Dana، مرت ٤١ يوما على زيارتك الأخيرة. لك خصم ١٠٪ عند زيارتك القادمة." }],
    ["Devanagari digits", { subject: "Dana, हमें आपकी याद आती है", body: "नमस्ते Dana, आपकी पिछली यात्रा को ४१ दिन हो गए हैं। अगली बार १०% की छूट पाएं।" }]
  ])("compares an amount written in %s as it would 10%%", (_name, draft) => {
    const refused = reviewGuestDraft(draft, context);
    expect(refused).toMatchObject({ problem: { kind: "draft_rejected", problem: expect.stringContaining("a number, a price or a percentage") } });
    expect(refused.problem).toEqual(reviewGuestDraft({ subject: "Dana", body: "Hi Dana, 10% off for you." }, context).problem);
    expect(reviewGuestDraft(draft, { ...context, ownerNote: "10% off." })).toEqual({ promises: "draft_not_english" });
  });

  it("reads the facts' own numbers in other digits, and refuses one that was not given", () => {
    const arabic = (days: string) => ({ subject: "اشتقنا إليك يا Dana", body: `مرحبا Dana، مرت ${days} يوما على زيارتك الأخيرة. نتمنى أن نراك قريبا.` });
    expect(reviewGuestDraft(arabic("٤١"), context)).toEqual({ promises: "draft_not_english" });
    expect(reviewGuestDraft(arabic("٤٥"), context)).toMatchObject({ problem: { kind: "draft_rejected" } });
    expect(reviewGuestDraft({ subject: korean.subject, body: "안녕하세요 Dana 님, 금요일 １０％ 할인!" }, withNote("금요일 １０％ 할인"))).toEqual({ promises: "draft_not_english" });
    expect(reviewGuestDraft({ subject: korean.subject, body: "안녕하세요 Dana 님, 금요일 ２０％ 할인!" }, withNote("금요일 １０％ 할인"))).toMatchObject({ problem: { kind: "draft_rejected" } });
  });

  it("still has to be clean and to keep to the numbers that were given", () => {
    const hola = (text: string) => ({ subject: spanish.subject, body: `Hola Dana, ${text} Te esperamos pronto en Harbor Noodle House.` });
    for (const text of ["han pasado 45 días desde tu última visita.", "tienes un 15% de descuento.", "reserva en https://example.test/mesa.", "han pasado 41 días, [nombre]."]) {
      expect(reviewGuestDraft(hola(text), context), text).toMatchObject({ problem: { kind: "draft_rejected" } });
    }
  });

  it.each([
    ["10 % de réduction ce vendredi", { subject: "À vendredi, Dana", body: "Bonjour Dana, profitez de 10 % de réduction ce vendredi. Nous serions ravis de vous revoir." }],
    ["5 € de descuento el viernes", { subject: spanish.subject, body: "Hola Dana, tienes 5 € de descuento el viernes. Te esperamos pronto." }],
    ["금요일 5,000원 할인", { subject: korean.subject, body: "안녕하세요 Dana 님, 금요일에 오시면 5,000원을 할인해 드려요." }]
  ])("lets through an amount written the way the note \"%s\" writes it", (note, draft) => {
    expect(reviewGuestDraft(draft, withNote(note))).toEqual({ promises: "draft_not_english" });
  });

  it("must still carry an amount from a note that can be read, and nothing from a note that cannot", () => {
    const hola = { subject: spanish.subject, body: "Hola Dana, han pasado 41 días desde tu última visita. Te esperamos pronto." };
    expect(reviewGuestDraft(hola, withNote("10% off this Friday."))).toMatchObject({ promises: "draft_not_english", problem: { kind: "offer_changed" } });
    expect(reviewGuestDraft(hola, withNote("Nada de descuentos del 10% esta vez, solo un saludo."))).toEqual({ promises: "draft_not_english" });
  });
});

describe("drafts in the owner's language", () => {
  const unreadable = { promisesChecked: false, promisesUnchecked: { reason: "draft_not_english", message: "We could not check this draft for promises because it is not in English. Read it before sending." } };

  it("returns a Korean draft unchecked, with the reason in plain words", async () => {
    const { server, provider } = await model(korean);
    const draft = await draftGuestMessage(provider, input);
    expect(draft).toMatchObject({ subject: korean.subject, ...unreadable });
    expect(draft.body).toContain(korean.body);
    expect(server.requests).toHaveLength(1);
  });

  it("returns a Spanish draft unchecked, with the reason in plain words", async () => {
    const { server, provider } = await model(spanish);
    const draft = await draftGuestMessage(provider, noted("Escríbele en español. Postre gratis este viernes."));
    expect(draft).toMatchObject({ subject: spanish.subject, ...unreadable });
    expect(server.requests).toHaveLength(1);
  });

  it("still checks an English draft, and says so", async () => {
    const first = await model(good);
    const draft = await draftGuestMessage(first.provider, input);
    expect(draft.promisesChecked).toBe(true);
    expect(draft).not.toHaveProperty("promisesUnchecked");

    const second = await model(body("Hi Dana, a free dessert is on the menu for you."));
    expect(await kindOf(draftGuestMessage(second.provider, input))).toBe("draft_rejected");
    expect(second.server.requests).toHaveLength(2);
  });

  it("still checks an English draft that names one dish from another language", async () => {
    const dish = "Hi Dana,\n\nIt has been 41 days since your last visit. The 비빔밥 is back and we would love to see you again.\n\nHarbor Noodle House";
    const first = await model(body(dish));
    const draft = await draftGuestMessage(first.provider, noted("Tell them the 비빔밥 is back."));
    expect(draft.promisesChecked).toBe(true);
    expect(draft).not.toHaveProperty("promisesUnchecked");

    const second = await model(body(`${dish}\n\nYour first bowl is free.`));
    expect(await kindOf(draftGuestMessage(second.provider, noted("Tell them the 비빔밥 is back.")))).toBe("draft_rejected");
  });

  it("says a draft was checked only when the checks ran on that very draft", async () => {
    const mixed = body("Hi Dana,\n\nIt has been 41 days since your last visit and we would love to see you again. Te regalamos un postre gratis este viernes.\n\nHarbor Noodle House");
    const { provider } = await model(mixed);
    const draft = await draftGuestMessage(provider, input);
    expect(draft.promisesChecked).toBe(false);
    expect(draft.promisesChecked).toBe(reviewGuestDraft(mixed, context).promises === "checked");
  });

  it("names the note when the note is what it cannot read", async () => {
    const { provider } = await model(body("Hi Dana, it has been 41 days since your last visit. Come by for 10% off."));
    const draft = await draftGuestMessage(provider, noted("10% de descuento por ser cliente fiel"));
    expect(draft).toMatchObject({ promisesChecked: false, promisesUnchecked: { reason: "note_not_english", message: AI_PROMISES_UNCHECKED_MESSAGES.note_not_english } });
  });

  it("never reports a check while the switch is off, and gives no reason, whatever the language", async () => {
    for (const answer of [good, korean, spanish]) {
      const { provider } = await model(answer);
      const draft = await draftGuestMessage(provider, { ...input, onlyPromiseFromFacts: false });
      expect(draft.promisesChecked).toBe(false);
      expect(draft).not.toHaveProperty("promisesUnchecked");
    }
    expect(Object.keys(AI_PROMISES_UNCHECKED_MESSAGES)).toEqual(["draft_not_english", "note_not_english"]);
  });

  it("refuses a mostly Korean draft that makes its promise in English", async () => {
    const mixed = { subject: korean.subject, body: "안녕하세요 Dana 님,\n\n마지막 방문 이후 41일이 지났어요. Free dessert on us this Friday!\n\nHarbor Noodle House" };
    const { server, provider } = await model(mixed);
    expect(await kindOf(draftGuestMessage(provider, input))).toBe("draft_rejected");
    expect(server.requests).toHaveLength(2);
  });

  it("asks for the owner's language, never for English, and still states the promise rule", async () => {
    const { server, provider } = await model(spanish);
    await draftGuestMessage(provider, { ...noted("Escríbele en español."), guidanceOverride: "Escribimos siempre en español, con cariño." });
    const { system } = sent(server);
    expect(system).not.toMatch(/English/);
    expect(system).toContain(
      "Language: if the owner's note in the data asks for a language, write in it. Otherwise, if the note on how this restaurant sounds asks for one, write in that. Otherwise write in the language the owner's note is written in, or with no owner's note, the language the note on how this restaurant sounds is written in."
    );
    expect(system).toContain(AI_PROMISE_RULE);
    expect(system).toContain("Escribimos siempre en español, con cariño.");

    const off = await model(good);
    await draftGuestMessage(off.provider, { ...input, onlyPromiseFromFacts: false });
    expect(sent(off.server).system).not.toMatch(/English/);
    expect(sent(off.server).system).toContain("Language: if the owner's note in the data asks for a language, write in it.");
  });
});

describe("an English message from a note in another language", () => {
  const koreanNote = "손님께는 영어로 써 주세요. 이번 금요일 10% 할인.";
  const offer = (amount: string) => body(`Hi Dana,\n\nIt has been 41 days since your last visit. Come by for ${amount} off this Friday.\n\nHarbor Noodle House`);

  it("returns the draft unchecked, with the reason, because its offer and day words cannot be compared with the note", async () => {
    const { server, provider } = await model(offer("10%"));
    const draft = await draftGuestMessage(provider, noted(koreanNote));
    expect(draft).toMatchObject({
      subject: offer("10%").subject,
      promisesChecked: false,
      promisesUnchecked: { reason: "note_not_english", message: "We could not compare this draft with your note because the note is not in English. Read it before sending." }
    });
    expect(server.requests).toHaveLength(1);
  });

  it("still refuses the same draft on the amount when the amount is not the note's", async () => {
    expect(reviewGuestDraft(offer("20%"), withNote(koreanNote))).toMatchObject({ problem: { kind: "draft_rejected", problem: expect.stringContaining("a number, a price or a percentage") } });
    const { provider } = await model(offer("20%"));
    expect(await kindOf(draftGuestMessage(provider, noted(koreanNote)))).toBe("draft_rejected");
  });

  it.each([
    ["a Korean note", koreanNote],
    ["a Spanish note", "Escríbele en inglés. 10% de descuento este viernes."],
    ["an English note", "Invite them back this Friday."],
    ["no note", undefined]
  ])("still refuses an English draft that claims a reward the facts do not show, with %s", (_name, note) => {
    const claims = body("Hi Dana, it has been 41 days since your last visit. Your reward is ready and waiting.");
    expect(reviewGuestDraft(claims, { restaurantName: "Harbor Noodle House", facts: quiet, ownerNote: note })).toMatchObject({
      problem: { kind: "draft_rejected", problem: "It talked about a reward, but the facts have none. Do not mention rewards." }
    });
  });

  it("keeps an English note's behaviour: its offer and day are compared, and the draft is called checked", () => {
    const note = withNote("10% off this Friday.");
    expect(reviewGuestDraft(offer("10%"), note)).toEqual({ promises: "checked" });
    expect(reviewGuestDraft(offer("20%"), note)).toMatchObject({ promises: "checked", problem: { kind: "draft_rejected" } });
    expect(reviewGuestDraft(body("Hi Dana, come by for 10% off this Saturday."), note)).toMatchObject({ promises: "checked", problem: { kind: "draft_rejected", problem: expect.stringContaining("day") } });
    expect(reviewGuestDraft(body("Hi Dana, come by for 10% off this Friday and a free dessert."), note)).toMatchObject({ promises: "checked", problem: { kind: "draft_rejected" } });
    expect(reviewGuestDraft(body("Hi Dana, we would love to see you."), note)).toMatchObject({ promises: "checked", problem: { kind: "offer_changed" } });
  });
});

describe("what an owner is told about the check", () => {
  it("says what it catches and what it does not, and never that a draft is safe to send", () => {
    expect(AI_PROMISE_CHECK_LIMITS).toBe(
      "This check catches common English offer wording, and numbers and amounts that are not in the guest's details or your note. It does not understand other languages or everyday phrasing. Read every draft before you send it."
    );
    const sentences = [AI_PROMISE_CHECK_LIMITS, ...Object.values(AI_PROMISES_UNCHECKED_MESSAGES), AI_ERROR_MESSAGES.draft_rejected, AI_ERROR_MESSAGES.offer_changed];
    for (const sentence of sentences) expect(sentence).not.toMatch(/\bsafe|verified|guarantee|approved|nothing wrong/i);
    for (const message of Object.values(AI_PROMISES_UNCHECKED_MESSAGES)) expect(message).toMatch(/Read it before sending\.$/);
  });
});
