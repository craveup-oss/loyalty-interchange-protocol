import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  CustomerLoyaltyResolver,
  LEGACY_LIP_CUSTOMER_IDENTITY_ISSUER,
  MemoryCustomerDirectoryRepository
} from "@loyalty-interchange/identity";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import { LipClient } from "@loyalty-interchange/sdk";
import { startReferenceServer } from "@loyalty-interchange/server";
import { makeOrder, makeProgram } from "../fixtures.js";

it.each(["active", "closed", "new"])("resolves a %s customer across the issuer change", async (scenario) => {
  const engine = new LoyaltyEngine(makeProgram());
  const apiKey = "issuer-integration-key";
  const running = await startReferenceServer(engine, { apiKey });
  try {
    const lip = new LipClient({ baseUrl: running.url, apiKey, source: { system: "issuer-test" } });
    const programId = "demo-foodservice";
    const customerId = "customer-001";
    const resolver = new CustomerLoyaltyResolver({
      repository: new MemoryCustomerDirectoryRepository(),
      customerId: () => customerId,
      lip
    });
    const input = {
      tenantId: "acme",
      programId,
      principal: { issuer: "https://identity.example.com", subject: "first", claims: {} }
    };
    if (scenario === "new") {
      const { memberLink } = await resolver.resolve(input);
      const result = await lip.members.lookup({
        program_id: programId,
        identity: { type: "external", issuer: "openregulars-customer", value: customerId }
      });
      expect(result.member?.member_id).toBe(memberLink.memberId);
      return;
    }

    const { member } = await lip.members.enroll({
      member_id: "member-001",
      program_id: programId,
      identity: { type: "external", issuer: "craveup-customer", value: customerId }
    });
    await lip.accruals.post({ member_id: member.member_id, order: makeOrder() });
    if (scenario === "closed") {
      engine.cancelMember(member.member_id);
      await expect(resolver.resolve(input)).rejects.toMatchObject({ code: "member_conflict" });
      expect(engine.exportState().members).toHaveLength(1);
      return;
    }

    const { memberLink } = await resolver.resolve(input);
    expect(memberLink.memberId).toBe(member.member_id);
    expect((await resolver.resolve(input)).memberLink).toEqual(memberLink);
    expect(engine.exportState().members).toHaveLength(1);
    const account = await lip.accounts.get({ program_id: programId, member_id: memberLink.memberId });
    expect(account.balances[0]?.amount).toBe(110);
  } finally {
    await running.close();
  }
});

it("avoids duplicate members during a mixed-version enrollment race and recovers on retry", async () => {
  const engine = new LoyaltyEngine(makeProgram());
  const apiKey = "issuer-integration-key";
  const running = await startReferenceServer(engine, { apiKey });
  try {
    const lip = new LipClient({ baseUrl: running.url, apiKey, source: { system: "issuer-test" } });
    const programId = "demo-foodservice";
    const customerId = "customer-001";
    let oldMemberId = "";
    const originalLookup = lip.members.lookup.bind(lip.members);
    let injected = false;
    const racingLip: Pick<LipClient, "members"> = {
      members: {
        ...lip.members,
        lookup: async (query, options) => {
          const result = await originalLookup(query, options);
          if (!injected) {
            injected = true;
            // Simulate an old instance enrolling with the same idempotency key after lookup missed.
            const idempotencyKey = `customer-member:${createHash("sha256")
              .update(JSON.stringify(["acme", customerId, programId]))
              .digest("hex")}`;
            const enrolled = await lip.members.enroll(
              {
                program_id: programId,
                identity: { type: "external", issuer: LEGACY_LIP_CUSTOMER_IDENTITY_ISSUER, value: customerId }
              },
              { idempotencyKey }
            );
            oldMemberId = enrolled.member.member_id;
          }
          return result;
        }
      }
    };
    const resolver = new CustomerLoyaltyResolver({
      repository: new MemoryCustomerDirectoryRepository(),
      customerId: () => customerId,
      lip: racingLip
    });
    const input = {
      tenantId: "acme",
      programId,
      principal: { issuer: "https://identity.example.com", subject: "first", claims: {} }
    };

    await expect(resolver.resolve(input)).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(engine.exportState().members).toHaveLength(1);

    const { memberLink } = await resolver.resolve(input);
    expect(memberLink.memberId).toBe(oldMemberId);
    expect(engine.exportState().members).toHaveLength(1);
  } finally {
    await running.close();
  }
});
