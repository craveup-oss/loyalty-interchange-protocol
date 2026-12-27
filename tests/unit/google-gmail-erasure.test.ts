import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gmailHarness, type GmailHarness } from "./google-gmail-harness.js";

describe("erasing a guest who was sent email", () => {
  let harness: GmailHarness;

  beforeEach(async () => {
    harness = await gmailHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  const erase = async (memberId: string): Promise<void> => {
    harness.engine.eraseMember(memberId);
    const erased = new Set([memberId]);
    await harness.customers.forgetMembers(erased);
    await harness.engagement.forgetMembers(erased);
    await harness.log.forgetMembers(erased);
  };

  it("removes what Gmail sending stored about them and keeps other guests' records", async () => {
    harness.google.sendBehaviours = ["accept", { status: 500 }];
    const job = await harness.send();
    expect(harness.log.holdsDetails("ada")).toBe(true);
    expect(harness.log.holdsDetails("cy")).toBe(false);
    await harness.send({ segment: "ada-only", purpose: "transactional" });

    await erase("ada");
    expect(harness.log.holdsDetails("ada")).toBe(false);
    expect(harness.customers.holdsDetails("ada")).toBe(false);
    expect(harness.engine.inspectMemberErasure("ada").erased).toBe(true);
    // Cy's message still needs a look, and Ada's is still known to be sent.
    expect(harness.log.needingReview()).toEqual([expect.objectContaining({ member_id: "cy" })]);
    await harness.engagement.runJob(job.job_id);
    expect(harness.google.sent).toHaveLength(2);
  });

  it("leaves no address or name in the message job, the delivery record or the send record", async () => {
    harness.google.sendBehaviours = [{ status: 400 }, "accept_then_drop"];
    await harness.send();
    await harness.send({ purpose: "transactional" });
    await erase("ada");
    await erase("cy");
    const stored = JSON.stringify([harness.engagement.snapshot(), harness.log.needingReview()]);
    expect(stored).not.toMatch(/example\.test|Lovelace|Young/);
    expect(stored).not.toMatch(/fake-message|fake-thread/);
    // The ids stay, as they do in the ledger, so reports still add up.
    expect(stored).toContain("\"member_id\":\"ada\"");
  });

  it("never sends to an erased guest again, whatever the purpose", async () => {
    await erase("ada");
    const marketing = await harness.send({ segment: "ada-only" });
    const receipt = await harness.send({ segment: "ada-only", purpose: "transactional" });
    expect(marketing.deliveries[0]).toMatchObject({ status: "skipped", error: "member_erased" });
    expect(receipt.deliveries[0]).toMatchObject({ status: "skipped", error: "member_erased" });
    expect(harness.google.requests.send).toBe(0);
  });
});
