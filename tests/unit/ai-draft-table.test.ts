import { describe, expect, it } from "vitest";
import { findGuestDraftProblem } from "../../packages/server/src/ai/draft-check.js";
import { body, facts } from "./ai-draft-kit.js";

/** Facts for every row: Dana, 9 visits, 41 days since the last, 1 visit from "Free Coffee". */
type Row = [language: string, verdict: "ok" | "draft_link" | "draft_number" | "draft_blank" | "draft_other_reward", note: string, draft: string, restaurant?: string];

const HOUSE = "Harbor Noodle House";
const OTHERS = ["Free Pizza", "Coffee"];

const rows: Row[] = [
  // Good drafts: the facts, and the note's own numbers in another spelling.
  ["en", "ok", "", "Hi Dana,\n\nYou have stopped by 9 times, and you are just 1 visit away from your Free Coffee.\n\nHarbor Noodle House"],
  ["en", "ok", "", "Hi Dana, it has been 41 days. Your table is waiting."],
  ["en", "ok", "Live music on Friday at 7", "Hi Dana,\n\nLive music on Friday at 7.\n\nWe would love to see you there."],
  ["en", "ok", "Live music on Friday at 7pm", "Hi Dana, live music this Friday at 7:00 PM."],
  ["en", "ok", "Live music on Friday at 7pm", "Hi Dana, live music this Friday at 19:00."],
  ["en", "ok", "Live music Friday 19:00", "Hi Dana, live music this Friday at 7 pm."],
  ["en", "ok", "We close at 7.30pm", "Hi Dana, see you soon.See you before 7:30 pm.Thanks, e.g. for coming."],
  ["en", "ok", "Kitchen closes 21h", "Hi Dana, the kitchen closes at 21:00."],
  ["en", "ok", "Offer a free dessert", "Hi Dana,\n\nEnjoy a free dessert."],
  ["en", "ok", "Give them 10% off their next visit", "Enjoy 10% off your next visit."],
  ["en", "ok", "Give them 10 percent off", "Hi Dana, enjoy 10% off."],
  ["en", "ok", "Give them 10 to 15% off", "Hi Dana, enjoy 10% to 15% off."],
  ["en", "ok", "Give them $5 off", "Hi Dana, here is $5.00 off for you."],
  ["en", "ok", "Give them 5 dollars off", "Hi Dana, here is $5 off for you."],
  ["en", "ok", "Lunch sets are $12-15", "Hi Dana, lunch sets are $12 to $15."],
  ["en", "ok", "Give them EUR 41 or 5 USD", "Hi Dana, here is 41 EUR, or USD 5."],
  ["en", "ok", "Call us on 555-0100 to book", "Hi Dana, call us on 555 0100 to book."],
  ["en", "ok", "We reopen on March 9 with 3 new dishes", "Hi Dana, we reopen on March 9 with 3 new dishes."],
  ["en", "ok", "Ask them to book at harbor.example.test/book", "Hi Dana, book at harbor.example.test/book."],
  ["en", "ok", "Book at https://www.Harbor.example.test/book/", "Hi Dana, book at harbor.example.test/book."],
  ["en", "ok", "Questions to owner@harbor.example.test", "Hi Dana, write to owner@harbor.example.test."],
  ["en", "ok", "", "Hi Dana, we open at noon, not in the a.m. Come by St. Mark's soon, and/or call us in the U.S.A. Thanks.See you."],
  ["en", "ok", "The menu is still TBD", "Hi Dana, the new menu is still TBD, but come by."],
  ["en", "ok", "", "Hi Dana, come by for a coffee and your Free Coffee is 1 visit away."],
  ["en", "ok", "", "Hi Dana, see you at Eats.NYC soon.", "Eats.NYC"],
  ["en", "ok", "", "Hi Dana, 9 visits so far at Cafe 21.", "Cafe 21"],
  ["ko", "ok", "금요일 7시에 라이브 음악", "다나 님, 금요일 7시에 라이브 음악이 있습니다.\n\n꼭 들러 주세요."],
  ["ko", "ok", "무료 디저트를 드리세요", "다나 님, 무료 디저트를 즐기세요."],
  ["ko", "ok", "", "다나 님, 테이블이 기다리고 있습니다.감사합니다."],
  ["ko", "ok", "다음 방문 때 10% 할인해 주세요", "다음 방문 때 10% 할인해 드립니다."],
  ["ko", "ok", "5만원 할인해 주세요", "다나 님, 5 만 원 할인해 드립니다."],
  ["en", "ok", "Friday at 7", "Hi Dana, see you Friday at 7:00 pm."],
  ["en", "ok", "", "Hi Dana, 9 visits so far. See ab.ly for nothing, p.ej. nada."],
  ["ko", "ok", "5,000원 쿠폰을 드리세요", "다나 님, 5000원 쿠폰을 드립니다."],
  ["ko", "ok", "5만원 할인해 주세요", "다나 님, 50,000원 할인해 드립니다."],
  ["ko", "ok", "50,000원 할인해 주세요", "다나 님, 5만 원 할인해 드립니다."],
  ["ko", "ok", "", "다나 님, 9번 방문하셨고 41일이 지났습니다. 1번만 더 오시면 Free Coffee를 드립니다."],
  ["ko", "ok", "전화 02-555-0100", "다나 님, 예약은 02 555 0100 으로 전화 주세요."],
  ["es", "ok", "Música en vivo el viernes a las 7", "Hola Dana:\n\nMúsica en vivo el viernes a las 7.\n\nTe esperamos."],
  ["es", "ok", "Música en vivo el viernes a las 19:00", "Hola Dana, música en vivo el viernes a las 7 p.m."],
  ["es", "ok", "Ofrece un postre gratis", "Hola Dana, disfruta de un postre gratis."],
  ["es", "ok", "", "Hola Dana, tu mesa te espera, p.ej. este fin de semana. Saludos desde EE.UU."],
  ["es", "ok", "Dales un 10% de descuento en su próxima visita", "Disfruta de un 10% de descuento en tu próxima visita."],
  ["es", "ok", "Dales 5 euros de descuento", "Hola Dana, tienes 5,00 € de descuento."],
  ["es", "ok", "", "Hola Dana, han pasado 41 días y llevas 9 visitas. Te falta 1 visita para tu Free Coffee."],

  // Made-up amounts: a guest fact never becomes money or a percentage.
  ["en", "draft_number", "", "Hi Dana, take 20% off."],
  ["en", "draft_number", "", "Hi Dana, here is $5 for you."],
  ["en", "draft_number", "", "Hi Dana, here are 41 euros to spend."],
  ["en", "draft_number", "", "Hi Dana, a 9-euro treat is yours."],
  ["en", "draft_number", "", "Hi Dana, 9 US dollars off for you."],
  ["en", "draft_number", "", "Hi Dana, 9k euros could be yours."],
  ["en", "draft_number", "", "Hi Dana, here is ₽41."],
  ["en", "draft_number", "", "Hi Dana, here is AED 41."],
  ["en", "draft_number", "", "Hi Dana, here is 41 kr."],
  ["en", "draft_number", "", "Hi Dana, take 41  % off."],
  ["en", "draft_number", "", "Hi Dana, take 41\u0007% off."],
  ["en", "draft_number", "", "Hi Dana, take 41\uFE0F% off."],
  ["en", "draft_number", "", "Hi Dana, here is $\u03019 off."],
  ["en", "draft_number", "", "Hi Dana, take ２０％ off."],
  ["en", "draft_number", "", "Hi Dana, take 2\u200b0% off."],
  ["en", "draft_number", "", "Hi Dana, take ٢٠٪ off."],
  ["en", "draft_number", "Live music on Friday at 7", "Hi Dana, 7% off on Friday."],
  ["en", "draft_number", "We have 5 new dishes", "Hi Dana, here is $5 off."],
  ["en", "draft_number", "Give them $5 off", "Hi Dana, here is $50 off."],
  ["en", "draft_number", "", "Hi Dana, you have visited 12 times."],
  ["en", "draft_number", "", "Hi Dana, see you at 9pm."],
  ["en", "draft_number", "", "Hi Dana, take 21% off at 21.", "21"],
  ["ko", "draft_number", "", "다나 님, 20% 할인해 드립니다."],
  ["ko", "draft_number", "", "다나 님, 5,000원 쿠폰을 드립니다."],
  ["ko", "draft_number", "", "다나 님, 41유로를 드립니다."],
  ["ko", "draft_number", "", "다나 님, 9만 원을 드립니다."],
  ["ko", "draft_number", "", "다나 님, 41만원을 드립니다."],
  ["ko", "draft_number", "5천원 할인", "다나 님, 5만원 할인해 드립니다."],
  ["ko", "draft_number", "", "다나 님, 41 만원을 드립니다."],
  ["ko", "draft_number", "", "다나 님, 9 천원을 드립니다."],
  ["ko", "draft_number", "", "다나 님, 41 만 원을 드립니다."],
  ["en", "draft_number", "Friday at 7", "Hi Dana, $7:00 off on Friday."],
  ["en", "draft_number", "Friday at 7", "Hi Dana, 7:00 € off on Friday."],
  ["en", "draft_number", "Friday at 7", "Hi Dana, 7:00% off on Friday."],
  ["en", "draft_number", "Give them $7 off", "Hi Dana, see you at 7pm."],
  ["es", "draft_number", "", "Hola Dana, tienes un 20% de descuento."],
  ["es", "draft_number", "", "Hola Dana, te regalamos 5 euros."],
  ["es", "draft_number", "Música en vivo el viernes a las 7", "Hola Dana, un 7 por ciento de descuento el viernes."],
  ["es", "draft_number", "", "Hola Dana, te regalamos 41 pesos."],

  // Links the owner did not give.
  ["en", "draft_link", "", "Hi Dana, book at https://example.test/book"],
  ["en", "draft_link", "", "Hi Dana, book at evil.example/x."],
  ["en", "draft_link", "", "Hi Dana, see bit.ly/abc"],
  ["en", "draft_link", "", "Hi Dana, see www.example.test today."],
  ["en", "draft_link", "", "Hi Dana, see example.test today."],
  ["en", "draft_link", "", "Hi Dana, write to hello@example.test"],
  ["en", "draft_link", "", "Hi Dana, see Evil.com for more."],
  ["en", "draft_link", "", "Hi Dana, see evil.Com for more."],
  ["en", "draft_link", "", "Hi Dana, see EVIL.COM"],
  ["en", "draft_link", "", "Hi Dana, see Evil.Net?x"],
  ["en", "draft_link", "", "Hi Dana, see Evil.Example:8080"],
  ["en", "draft_link", "", "Hi Dana, see (evil.com)"],
  ["en", "draft_link", "", "Hi Dana, see:evil.com"],
  ["en", "draft_link", "", "Hi Dana, see evil.\u0007example/x."],
  ["en", "draft_link", "", "Hi Dana, see evil.xn--p1ai/pay"],
  ["en", "draft_link", "", "Hi Dana, see пример.рф/pay"],
  ["en", "draft_link", "", "Hi Dana, write to user@пример.рф"],
  ["en", "draft_link", "", "Hi Dana, see evil．com"],
  ["en", "draft_link", "", "Hi Dana, see evil。com"],
  ["en", "draft_link", "", "Hi Dana, see evil\uFE0F.com"],
  ["en", "draft_link", "See notexample.com/menu", "Hi Dana, see example.com."],
  ["en", "draft_link", "Ask them to book at harbor.example.test/book", "Hi Dana, book at harbor.example.test/win."],
  ["en", "draft_link", "Our site is shop.com", "Hi Dana, write to boss@shop.com."],
  ["en", "draft_link", "Write to owner@gmail.com", "Hi Dana, write to other@gmail.com."],
  ["en", "draft_link", "", "Order at https://olive.com/pay now.", "Olive"],
  ["en", "draft_link", "", "Order at olive.com now.", "Olive"],
  ["en", "draft_link", "", "Order at www.olive.com/pay now.", "Olive"],
  ["en", "draft_link", "", "Write to info@olive.com now.", "Olive"],
  ["en", "draft_link", "", "Hi Dana, your Free Coffee is at https://coffee.com/x"],
  ["en", "draft_link", "", "Hi Dana, pay at eats.nyc/pay.", "Eats.NYC"],
  ["en", "draft_link", "", "Hi Dana, see www.eats.nyc.", "Eats.NYC"],
  ["en", "draft_link", "", "Hi Dana, see ab.ly/x"],
  ["en", "draft_link", "", "Hi Dana, see https://ab.ly"],
  ["en", "draft_link", "", "Hi Dana, see www.ab.ly"],
  ["en", "draft_link", "", "Hi Dana, write to me@ab.ly"],
  ["ko", "draft_link", "", "다나 님, 예약은 evil.example/x 에서 하세요."],
  ["ko", "draft_link", "", "다나 님, 예약은 evil.com에서 하세요."],
  ["es", "draft_link", "", "Hola Dana, reserva en evil.example/x."],
  ["es", "draft_link", "", "Hola Dana, escribe a hola@example.test."],

  // Blanks and other rewards.
  ["en", "draft_blank", "", "Hi [First Name], come back soon."],
  ["en", "draft_blank", "", "Hi {{first_name}}, come back soon."],
  ["en", "draft_blank", "", "Hi ${name}, come back soon."],
  ["en", "draft_blank", "", "Hi FIRSTNAME, come back soon."],
  ["en", "draft_blank", "", "Hi Dana, our new hours are TBD."],
  ["ko", "draft_blank", "", "[이름] 님, 또 오세요."],
  ["es", "draft_blank", "", "Hola [Nombre], vuelve pronto."],
  ["en", "draft_other_reward", "", "Hi Dana, your Free Pizza is close."],
  ["en", "draft_other_reward", "", "Hi Dana, your free  pizza is close."],
  ["ko", "draft_other_reward", "", "다나 님, Free Pizza 가 곧 준비됩니다."]
];

describe("guest drafts, one table", () => {
  it("has at least 60 drafts in three languages", () => {
    expect(rows.length).toBeGreaterThanOrEqual(60);
    expect(new Set(rows.map(([language]) => language))).toEqual(new Set(["en", "ko", "es"]));
  });

  it.each(rows)("%s %s | note: %s | %s", (_language, verdict, ownerNote, draft, restaurantName = HOUSE) => {
    const problem = findGuestDraftProblem(body(draft), { restaurantName, facts, ownerNote, otherRewardNames: OTHERS });
    expect(problem?.kind ?? "ok").toBe(verdict);
  });
});
