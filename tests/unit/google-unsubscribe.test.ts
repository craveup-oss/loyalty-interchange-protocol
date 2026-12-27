import { describe, expect, it } from "vitest";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import {
  CustomerDataService,
  GMAIL_UNSUBSCRIBE_PATH,
  checkGmailPublicUrl,
  createUnsubscribeToken,
  googleSigningKey,
  handleUnsubscribeRequest,
  readUnsubscribeToken,
  unsubscribeLink,
  type CustomerDataState
} from "@loyalty-interchange/server";
import { makeProgram } from "../fixtures.js";
import { MemorySecretStore, MemoryStateStore } from "./google-fakes.js";

async function setup() {
  const engine = new LoyaltyEngine(makeProgram());
  const store = new MemoryStateStore<CustomerDataState>();
  const customers = await CustomerDataService.create({ engine, persistEngine: () => undefined, store });
  for (const id of ["ada", "ben", "gone"]) {
    await customers.upsertProfile({ member_id: id, email: `${id}@example.test`, consent: { marketing: true, source: "checkout" } });
  }
  const secrets = new MemorySecretStore();
  const key = await googleSigningKey(secrets);
  const post = (token: string) => handleUnsubscribeRequest({ method: "POST", token, secrets, consent: customers, restaurantName: "Corner <Bistro>" });
  return { engine, store, customers, secrets, key, post };
}

describe("the unsubscribe link", () => {
  it("is a per-guest token only this install can make", async () => {
    const { key } = await setup();
    const token = createUnsubscribeToken(key, "ada");
    expect(readUnsubscribeToken(key, token)).toBe("ada");
    expect(createUnsubscribeToken(key, "ben")).not.toBe(token);
    expect(readUnsubscribeToken("another-install-key", token)).toBeUndefined();
    expect(readUnsubscribeToken(key, "nonsense")).toBeUndefined();
    expect(unsubscribeLink("https://rewards.example.com", key, "ada")).toBe(`https://rewards.example.com${GMAIL_UNSUBSCRIBE_PATH}${token}`);
    expect(unsubscribeLink("https://rewards.example.com/loyalty/", key, "ada")).toBe(`https://rewards.example.com/loyalty${GMAIL_UNSUBSCRIBE_PATH}${token}`);
    // The link does not carry the guest's address.
    expect(Buffer.from(token.split(".")[0]!, "base64url").toString()).not.toContain("@");
  });

  it("needs a public https address that a guest's mail program can reach", () => {
    expect(checkGmailPublicUrl("https://rewards.example.com/")).toEqual({ ok: true, base: "https://rewards.example.com" });
    for (const value of [
      undefined, "", "rewards.example.com", "http://rewards.example.com", "https://localhost:3210", "https://127.0.0.1",
      "https://203.0.113.9", "https://rewards.local", "https://owner@rewards.example.com", "https://rewards.example.com/?x=1",
      "https://rewards.example.com/#top"
    ]) {
      const result = checkGmailPublicUrl(value);
      expect(result.ok, String(value)).toBe(false);
      if (!result.ok) expect(result.problem).toMatch(/public address/);
    }
  });

  it("records the guest's no through the existing consent path, without sign-in", async () => {
    const { engine, customers, key, post } = await setup();
    const response = await post(createUnsubscribeToken(key, "ada"));
    expect(response.status).toBe(200);
    expect(customers.profile("ada")?.consent).toMatchObject({ marketing: false, source: "unsubscribe_link" });
    // The member record is what message jobs read.
    expect(engine.member("ada")?.attributes?.["marketing_consent"]).toBe(false);
    expect(customers.profile("ben")?.consent.marketing).toBe(true);
    // Pressing it again changes nothing and looks the same.
    expect(await post(createUnsubscribeToken(key, "ada"))).toEqual(response);
  });

  it("answers the same way for a real guest, an unknown guest and an erased guest", async () => {
    const { engine, customers, key, post } = await setup();
    engine.eraseMember("gone");
    await customers.forgetMembers(new Set(["gone"]));
    const real = await post(createUnsubscribeToken(key, "ada"));
    const answers = [
      await post(createUnsubscribeToken(key, "nobody")),
      await post(createUnsubscribeToken(key, "gone"))
    ];
    for (const answer of answers) expect(answer).toEqual(real);
    expect(customers.profile("ben")?.consent.marketing).toBe(true);
    expect(customers.profile("nobody")).toBeUndefined();
    expect(customers.holdsDetails("gone")).toBe(false);
    expect(real.body).toContain("Corner &lt;Bistro&gt;");
    expect(real.body).not.toMatch(/ada|example\.test/);
    expect(real.headers).toMatchObject({ "cache-control": "no-store", "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" });
  });

  it("says a damaged link is incomplete and how to opt out, the same way for every damaged link", async () => {
    const { customers, secrets, key, post } = await setup();
    const token = createUnsubscribeToken(key, "ada");
    const damaged = [token.slice(0, -4), token.split(".")[0]!, createUnsubscribeToken("another-install-key", "ben"), "made-up", ""];
    const answer = await post(damaged[0]!);
    expect(answer.status).toBe(400);
    expect(answer.body).toMatch(/link is incomplete/);
    expect(answer.body).toMatch(/reply to the email/i);
    expect(answer.body).not.toMatch(/You are unsubscribed|<form|ada/);
    for (const value of damaged) expect(await post(value)).toEqual(answer);
    const opened = await handleUnsubscribeRequest({ method: "GET", token: damaged[0]!, secrets, consent: customers, restaurantName: "Corner <Bistro>" });
    expect(opened).toEqual(answer);
    expect(customers.profile("ada")?.consent.marketing).toBe(true);
  });

  it("only shows a button when the link is opened, so a mail scanner cannot unsubscribe a guest", async () => {
    const { customers, secrets, key } = await setup();
    const token = createUnsubscribeToken(key, "ada");
    const opened = await handleUnsubscribeRequest({ method: "GET", token, secrets, consent: customers });
    expect(opened.status).toBe(200);
    expect(opened.body).toMatch(/<form method="post">/);
    expect(opened.body).toContain("this restaurant");
    expect(customers.profile("ada")?.consent.marketing).toBe(true);
    expect(await handleUnsubscribeRequest({ method: "GET", token: createUnsubscribeToken(key, "nobody"), secrets, consent: customers })).toEqual(opened);
    expect(await handleUnsubscribeRequest({ method: "HEAD", token, secrets, consent: customers })).toEqual(opened);
    const other = await handleUnsubscribeRequest({ method: "DELETE", token, secrets, consent: customers });
    expect(other).toMatchObject({ status: 405, headers: { allow: "GET, HEAD, POST" } });
  });

  it("does not say it worked when the no could not be saved", async () => {
    const { store, customers, key, post } = await setup();
    store.failNextSave = true;
    const failed = await post(createUnsubscribeToken(key, "ada"));
    expect(failed.status).toBe(503);
    expect(failed.body).toMatch(/try again/i);
    expect((await post(createUnsubscribeToken(key, "ada"))).status).toBe(200);
    expect(customers.profile("ada")?.consent.marketing).toBe(false);
  });
});
