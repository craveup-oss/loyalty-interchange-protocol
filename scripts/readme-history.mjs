// Eight weeks of made-up visits, so the README shows Admin the way an owner would see it.
import { createDemoPlatform } from "@loyalty-interchange/server";

const DAY = 86_400_000;
const RealDate = Date;

// name, days ago of each visit, marketing consent (undefined: never asked)
const guests = [
  ["Maya Chen", [54, 47, 40, 34, 27, 20, 13, 8, 2], true],
  ["Jordan Brooks", [52, 46, 39, 33, 26, 19, 12, 5, 1], true],
  ["Priya Shah", [50, 45, 41, 36, 31, 24, 17, 10, 3], undefined],
  ["Luis Martinez", [55, 49, 44, 38, 33, 29], true],
  ["Avery Morgan", [53, 48, 42, 35], false],
  ["Samira Okafor", [55, 51, 46, 41, 36, 30, 25, 18, 11, 4], true],
  ["Theo Lindgren", [43, 30, 16, 6], true],
  ["Nadia Rahman", [37, 22, 9, 1], undefined],
  ["Chris Doyle", [28, 14, 3], true],
  ["Emi Tanaka", [21, 11, 4], true],
  ["Rosa Delgado", [15, 5], true],
  ["Ben Walsh", [6], undefined],
  ["Ivy Laurent", [2], true]
];

async function at(time, action) {
  globalThis.Date = class extends RealDate {
    constructor(...values) { super(...(values.length > 0 ? values : [time])); }
    static now() { return time; }
  };
  try {
    return await action();
  } finally {
    globalThis.Date = RealDate;
  }
}

const context = (key) => ({
  protocol_version: "1.0", profile: "foodservice/1.0", request_id: key, idempotency_key: key,
  occurred_at: new Date().toISOString(), source: { system: "readme-images" }
});

function order(program, memberId, id) {
  const now = new Date().toISOString();
  const money = (amount) => ({ amount, currency: "USD" });
  return {
    order_id: id, order_number: id, member_id: memberId, channel: "counter", status: "paid",
    scope: { program_id: program.program_id, brand_id: "corner-coffee", merchant_id: "corner-coffee", location_id: "main-street" },
    business_date: now.slice(0, 10), placed_at: now, closed_at: now,
    lines: [{
      line_id: `${id}-1`, kind: "item", product_id: "latte", name: "Latte", quantity: 1, unit_price: money(550),
      subtotal: money(550), discount: money(0), tax: money(0), category_ids: ["drinks"], loyalty_eligible: true
    }],
    totals: { subtotal: money(550), discount: money(0), tax: money(0), tip: money(0), service_charge: money(0), total: money(550) },
    tenders: [{ tender_id: `${id}-t`, type: "card", amount: money(550) }]
  };
}

export async function writeSampleHistory(databasePath, program) {
  const platform = await createDemoPlatform({ databasePath, program, seed: false });
  const { engine, store, customerData } = platform;
  const now = RealDate.now();
  const visits = guests
    .flatMap(([name, days, consent], guest) => days.map((day, index) => ({
      name, consent, first: index === 0, id: name.toLowerCase().replace(" ", "-"),
      time: now - day * DAY - (guest * 37 + 20) * 60_000
    })))
    .sort((left, right) => left.time - right.time);
  try {
    for (const [index, { id, name, consent, first, time }] of visits.entries()) {
      await at(time, () => {
        if (first) engine.enroll({
          context: context(`join-${id}`), program_id: program.program_id, member_id: id,
          identity: { type: "external", value: id, issuer: "readme-images" },
          attributes: { name, email: `${id.split("-")[0]}@example.test`, ...(consent === undefined ? {} : { marketing_consent: consent }) }
        });
        engine.postAccrual({ context: context(`order-${index}`), member_id: id, order: order(program, id, `C-${1001 + index}`) });
      });
    }
    store.save(engine.exportState());
    for (const [name, , consent] of guests) {
      if (consent !== undefined) await customerData.setMarketingConsent(name.toLowerCase().replace(" ", "-"), consent, "signup");
    }
  } finally {
    await platform.close();
  }
}
