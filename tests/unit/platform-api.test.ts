import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import type { AsyncStateStore } from "@loyalty-interchange/storage";
import {
  CustomerDataService,
  type CustomerDataState,
  createDemoPlatform,
  startReferenceServer
} from "@loyalty-interchange/server";
import { expectGuestForgotten, openGuestMessages } from "../erased-guest-messages.js";
import { makeProgram } from "../fixtures.js";

describe("platform HTTP API", () => {
  it("runs a customer-to-campaign-to-attribution lifecycle outside /lip/v1", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-platform-api-"));
    const platform = await createDemoPlatform({
      databasePath: join(directory, "reference.db"),
      reset: true,
      seed: false
    });
    const apiKey = "platform-api-test-key";
    const running = await startReferenceServer(platform.engine, {
      apiKey,
      persistState: (state) => platform.store.save(state),
      admin: {
        campaigns: platform.campaigns,
        customerData: platform.customerData,
        engagement: platform.engagement,
        access: platform.access
      }
    });
    const request = async (path: string, init: RequestInit = {}) => fetch(`${running.url}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers
      }
    });
    try {
      expect((await fetch(`${running.url}/platform/v1`)).status).toBe(401);
      const root = await request("/platform/v1");
      expect(await root.json()).toMatchObject({
        api_version: "1.0",
        boundaries: {
          transaction_protocol: "/lip/v1",
          customer_engagement: "/platform/v1"
        }
      });

      const member = await request("/platform/v1/members", {
        method: "PUT",
        body: JSON.stringify({
          member_id: "member-001",
          external_id: "guest-001",
          email: "guest@example.test",
          consent: { marketing: true, source: "wallet-signup" }
        })
      });
      expect(member.status).toBe(200);

      const visit = await request("/platform/v1/events", {
        method: "POST",
        body: JSON.stringify({
          idempotency_key: "visit-001",
          member_id: "member-001",
          type: "visit.completed",
          occurred_at: new Date().toISOString()
        })
      });
      expect(visit.status).toBe(201);

      const segmentResponse = await request("/platform/v1/segments", {
        method: "PUT",
        body: JSON.stringify({
          name: "Recent opted-in guests",
          rules: {
            profile: { marketing_consent: true },
            event: { type: "visit.completed", minimum_count: 1, within_days: 30 }
          }
        })
      });
      const segment = (await segmentResponse.json()) as { segment: { segment_id: string } };
      const preview = await request("/platform/v1/segments/preview", {
        method: "POST",
        body: JSON.stringify({ segment_id: segment.segment.segment_id })
      });
      expect(await preview.json()).toMatchObject({ estimated_size: 1 });

      const login = await fetch(`${running.url}/admin/api/v1/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: apiKey })
      });
      expect(login.status).toBe(204);
      const setCookies = login.headers.getSetCookie();
      const cookie = setCookies.map((value) => value.split(";", 1)[0]).join("; ");
      const csrf = decodeURIComponent(
        setCookies.find((value) => value.startsWith("lip_admin_csrf="))!
          .split(";", 1)[0]!
          .slice("lip_admin_csrf=".length)
      );
      const adminPreview = await fetch(`${running.url}/admin/api/v1/segments/preview`, {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/json",
          "x-lip-csrf": csrf
        },
        body: JSON.stringify({ segment_id: segment.segment.segment_id })
      });
      expect(adminPreview.status).toBe(200);
      expect(await adminPreview.json()).toMatchObject({ estimated_size: 1 });

      const campaignResponse = await request("/platform/v1/campaigns", {
        method: "PUT",
        body: JSON.stringify({
          name: "Return visit reward",
          reward_id: "five-off",
          segment_id: segment.segment.segment_id,
          holdout_percent: 0,
          attribution_window_days: 7
        })
      });
      const campaign = (await campaignResponse.json()) as { campaign: { campaign_id: string } };
      const activated = await request("/platform/v1/campaigns/status", {
        method: "POST",
        body: JSON.stringify({ campaign_id: campaign.campaign.campaign_id, status: "active" })
      });
      expect(await activated.json()).toMatchObject({ campaign: { status: "active" } });
      const run = await request("/platform/v1/campaigns/run", {
        method: "POST",
        body: JSON.stringify({ campaign_id: campaign.campaign.campaign_id })
      });
      expect(await run.json()).toMatchObject({ run: { issued: 1, failed: 0 } });

      await request("/platform/v1/events", {
        method: "POST",
        body: JSON.stringify({
          idempotency_key: "conversion-001",
          member_id: "member-001",
          type: "purchase.completed",
          campaign_id: campaign.campaign.campaign_id,
          value_minor_units: 3150,
          currency: "USD"
        })
      });
      const report = await request(
        `/platform/v1/campaigns/report?campaign_id=${encodeURIComponent(campaign.campaign.campaign_id)}`
      );
      expect(await report.json()).toMatchObject({
        attribution: {
          targeted_members: 1,
          converted_members: 1,
          conversions: 1,
          attributed_value_minor_units: 3150,
          conversion_rate: 1
        }
      });

      const connector = await request("/platform/v1/connectors", {
        method: "PUT",
        body: JSON.stringify({
          name: "Example webhook",
          type: "webhook",
          configuration: { url: "https://example.test/messages" },
          secret: "example-only-secret-value"
        })
      });
      expect(connector.status).toBe(200);
      const connectors = await (await request("/platform/v1/connectors")).json() as {
        connectors: Array<Record<string, unknown>>;
      };
      expect(connectors.connectors[0]).toMatchObject({ secret_configured: true });
      expect(connectors.connectors[0]).not.toHaveProperty("secret");

      const analytics = await request("/platform/v1/analytics");
      expect(await analytics.json()).toMatchObject({
        customer_data: { profiles: { total: 1 }, events: { total: 2 } },
        loyalty: { campaigns: { runs: 1, rewards_issued: 1 } }
      });
      const adminSnapshot = await fetch(`${running.url}/admin/api/v1/snapshot`, {
        headers: { cookie }
      });
      expect(await adminSnapshot.json()).toMatchObject({
        customer_data: {
          profiles: [expect.objectContaining({ member_id: "member-001" })],
          events: expect.arrayContaining([
            expect.objectContaining({ type: "purchase.completed" })
          ])
        },
        engagement: {
          connectors: [expect.objectContaining({ secret_configured: true })]
        }
      });
    } finally {
      await running.close();
      await platform.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("enforces read/write roles and rejects location-scoped principals", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-platform-auth-"));
    const platform = await createDemoPlatform({
      databasePath: join(directory, "reference.db"),
      reset: true,
      seed: false
    });
    const viewer = await platform.access.createApiKey(
      { name: "Read only", role: "viewer" },
      platform.access.rootPrincipal()
    );
    const scoped = await platform.access.createApiKey(
      {
        name: "Scoped integration",
        role: "integration",
        allowed_location_ids: ["location-001"]
      },
      platform.access.rootPrincipal()
    );
    const running = await startReferenceServer(platform.engine, {
      apiKey: "platform-auth-root-key",
      admin: {
        campaigns: platform.campaigns,
        customerData: platform.customerData,
        access: platform.access
      }
    });
    try {
      const viewerRead = await fetch(`${running.url}/platform/v1/members`, {
        headers: { authorization: `Bearer ${viewer.secret}` }
      });
      expect(viewerRead.status).toBe(200);
      const viewerWrite = await fetch(`${running.url}/platform/v1/members`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${viewer.secret}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({ member_id: "member-001" })
      });
      expect(viewerWrite.status).toBe(403);
      expect(await viewerWrite.json()).toMatchObject({ code: "forbidden" });

      const scopedRead = await fetch(`${running.url}/platform/v1/members`, {
        headers: { authorization: `Bearer ${scoped.secret}` }
      });
      expect(scopedRead.status).toBe(403);
      expect(await scopedRead.json()).toMatchObject({ code: "location_scoped_forbidden" });
    } finally {
      await running.close();
      await platform.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("records a guest's yes or no everywhere marketing is checked", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-consent-"));
    const platform = await createDemoPlatform({ databasePath: join(directory, "reference.db"), reset: true, seed: false });
    const apiKey = "platform-api-test-key";
    const running = await startReferenceServer(platform.engine, {
      apiKey,
      persistState: (state) => platform.store.save(state),
      admin: {
        campaigns: platform.campaigns, customerData: platform.customerData,
        engagement: platform.engagement, access: platform.access
      }
    });
    const send = async (path: string, method: string, body: unknown, headers: Record<string, string> = { authorization: `Bearer ${apiKey}` }) =>
      fetch(`${running.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const consent = "/admin/api/v1/members/consent";
    const recorded = () => ({
      profile: platform.customerData.profile("member-001")?.consent.marketing,
      member: platform.engine.inspectAdmin().members[0]?.member.attributes?.["marketing_consent"]
    });
    try {
      await send("/platform/v1/members", "PUT", {
        member_id: "member-001", display_name: "Ana", email: "ana@example.test", consent: { marketing: true, source: "signup" }
      });

      const stopped = await send(consent, "POST", { member_id: "member-001", marketing: false });
      expect(stopped.status).toBe(200);
      expect(await stopped.json()).toMatchObject({ member: { consent: { marketing: false, source: "admin" }, display_name: "Ana", email: "ana@example.test" } });
      expect(recorded()).toEqual({ profile: false, member: false });
      const exported = await fetch(`${running.url}/admin/api/v1/exports/members?format=json`, { headers: { authorization: `Bearer ${apiKey}` } });
      expect(JSON.stringify(await exported.json())).not.toContain("ana@example.test");

      await send(consent, "POST", { member_id: "member-001", marketing: true });
      expect(recorded()).toEqual({ profile: true, member: true });

      // The same change through the platform API must not leave the two apart.
      await send("/platform/v1/members", "PUT", { member_id: "member-001", consent: { marketing: false } });
      expect(recorded()).toEqual({ profile: false, member: false });
      await send("/platform/v1/members", "PUT", { member_id: "member-001", phone: "+15555550101" });
      expect(recorded()).toEqual({ profile: false, member: false });

      expect((await send(consent, "POST", { member_id: "member-001", marketing: true }, {})).status).toBe(401);
      expect((await send(consent, "POST", { member_id: "member-001" })).status).toBe(422);
      expect((await send(consent, "POST", { member_id: "nobody", marketing: true })).status).toBe(404);
      expect(platform.engine.inspectAdmin().members).toHaveLength(1);

      await send("/admin/api/v1/members/erase", "POST", { member_id: "member-001" });
      expect((await send(consent, "POST", { member_id: "member-001", marketing: true })).status).toBe(409);
      await send("/platform/v1/members", "PUT", { member_id: "member-001", consent: { marketing: true } });
      expect(platform.engine.inspectMemberErasure("member-001").erased).toBe(true);
    } finally {
      await running.close();
      await platform.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  describe("erasing a guest", () => {
    const personal = /Ana|ana@example|5550101|allergy|web-form/;
    const stored = (path: string) => {
      const database = new DatabaseSync(path, { readOnly: true });
      try {
        const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
        return JSON.stringify(tables.map(({ name }) => database.prepare(`SELECT * FROM "${name}"`).all()));
      } finally {
        database.close();
      }
    };
    const addGuest = async ({ customerData }: Awaited<ReturnType<typeof createDemoPlatform>>) => {
      await customerData.upsertProfile({
        member_id: "guest-1", external_id: "Ana-external", display_name: "Ana", email: "ana@example.test", phone: "+15555550101",
        attributes: { note: "allergy" }, consent: { marketing: true, source: "web-form" }
      });
      await customerData.ingestEvent({ idempotency_key: "visit-1", member_id: "guest-1", type: "visit.completed", value_minor_units: 900, properties: { table: "Ana" } });
    };

    it("removes personal details from storage, keeps pseudonymous history, and refuses new details", async () => {
      const directory = mkdtempSync(join(tmpdir(), "lip-erase-"));
      const databasePath = join(directory, "reference.db");
      const receiver = createServer((_request, response) => response.end()).listen(0, "127.0.0.1");
      await once(receiver, "listening");
      const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
      const platform = await createDemoPlatform({
        databasePath, reset: true, seed: false, allowPrivateWebhookNetworks: true, webhooks: [{ url, secret: "sixteen-byte-secret" }]
      });
      const running = await startReferenceServer(platform.engine, {
        apiKey: "erase-key", persistState: (state) => platform.store.save(state),
        admin: {
          campaigns: platform.campaigns, customerData: platform.customerData, engagement: platform.engagement,
          access: platform.access, webhookManager: platform.webhooks
        }
      });
      const post = (path: string, method = "POST", body: unknown = { member_id: "guest-1" }) => fetch(`${running.url}${path}`, {
        method, headers: { authorization: "Bearer erase-key", "content-type": "application/json" }, body: JSON.stringify(body)
      });
      try {
        await addGuest(platform);
        await platform.webhooks.flush();
        expect(stored(databasePath)).toMatch(personal);

        expect(await (await post("/admin/api/v1/members/erase")).json()).toMatchObject({ erased: true });
        await platform.webhooks.flush();
        expect(stored(databasePath)).not.toMatch(personal);
        expect(platform.customerData.profile("guest-1")).toBeUndefined();
        expect(platform.customerData.listEvents({ member_id: "guest-1" })).toEqual([
          expect.objectContaining({ type: "visit.completed", value_minor_units: 900, properties: {} })
        ]);

        const again = { member_id: "guest-1", email: "ana@example.test" };
        expect((await post("/platform/v1/members", "PUT", again)).status).toBe(409);
        expect((await platform.customerData.importMembers({ idempotency_key: "again", rows: [again] })).status).toBe("failed");
        await expect(platform.customerData.ingestEvent({ idempotency_key: "late", member_id: "guest-1", type: "note", properties: { name: "Ana" } })).rejects.toMatchObject({ status: 409 });
        const replayed = await platform.customerData.ingestEvent({ idempotency_key: "visit-1", member_id: "guest-1", type: "visit.completed", value_minor_units: 900, properties: { table: "Ana" } });
        expect(replayed.properties).toEqual({});
        const membership = { plan_id: "premium", status: "active", valid_from: "2026-01-01T00:00:00.000Z", valid_until: "2099-01-01T00:00:00.000Z" } as const;
        expect(() => platform.engine.setMemberMembership("guest-1", membership)).toThrow(/erased/);
        expect((await post("/admin/api/v1/members/erase")).status).toBe(200);
        expect(await (await post("/admin/api/v1/members/inspect")).json()).toMatchObject({ erased: true });
        expect(stored(databasePath)).not.toMatch(personal);
      } finally {
        await running.close();
        await platform.close();
        receiver.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("reports a leftover profile and cleans it up at the next start", async () => {
      const directory = mkdtempSync(join(tmpdir(), "lip-erase-old-"));
      const databasePath = join(directory, "reference.db");
      const before = await createDemoPlatform({ databasePath, reset: true, seed: false });
      const running = await startReferenceServer(before.engine, { apiKey: "erase-key", admin: { customerData: before.customerData } });
      await addGuest(before);
      // Earlier versions erased only the member record.
      before.engine.eraseMember("guest-1");
      // They also let a membership put attributes back.
      const state = before.engine.exportState();
      for (const [, member] of state.members) member.attributes = { membership: { billing_reference: "Ana" } };
      before.store.save(state);
      const inspected = await fetch(`${running.url}/admin/api/v1/members/inspect`, {
        method: "POST", headers: { authorization: "Bearer erase-key", "content-type": "application/json" }, body: JSON.stringify({ member_id: "guest-1" })
      });
      expect(await inspected.json()).toMatchObject({ erased: false });
      await running.close();
      await before.close();

      const after = await createDemoPlatform({ databasePath, seed: false });
      try {
        expect(after.customerData.profile("guest-1")).toBeUndefined();
        expect(after.engine.inspectMemberErasure("guest-1").erased).toBe(true);
        expect(stored(databasePath)).not.toMatch(personal);
      } finally {
        await after.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("forgets what message jobs keep about the guest, and sends them nothing more", async () => {
      const directory = mkdtempSync(join(tmpdir(), "lip-erase-messages-"));
      const databasePath = join(directory, "reference.db");
      const platform = await createDemoPlatform({ databasePath, reset: true, seed: false, allowPrivateWebhookNetworks: true });
      const messages = await openGuestMessages(platform);
      try {
        await expectGuestForgotten(platform, messages, async () => stored(databasePath));
      } finally {
        await messages.close();
        await platform.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("reports leftover message jobs and cleans them up at the next start", async () => {
      const directory = mkdtempSync(join(tmpdir(), "lip-erase-messages-old-"));
      const databasePath = join(directory, "reference.db");
      const before = await createDemoPlatform({ databasePath, reset: true, seed: false, allowPrivateWebhookNetworks: true });
      const messages = await openGuestMessages(before);
      // Earlier versions erased the member record, the profile and the webhook copies only.
      before.engine.eraseMember("guest-1");
      before.store.save(before.engine.exportState());
      await before.customerData.forgetMembers(new Set(["guest-1"]));
      expect((await messages.send("/admin/api/v1/members/inspect", { member_id: "guest-1" })).body).toMatchObject({ erased: false });
      expect(stored(databasePath)).toMatch(personal);
      await messages.close();
      await before.close();

      const after = await createDemoPlatform({ databasePath, seed: false });
      try {
        expect(stored(databasePath)).not.toMatch(personal);
        expect(after.engagement.holdsDetails("guest-1")).toBe(false);
        expect(after.engagement.snapshot().jobs.find(({ idempotency_key }) => idempotency_key === "pair-waiting")).toMatchObject({
          content: { text: "We miss you" }, status: "queued"
        });
      } finally {
        await after.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("keeps another guest's change when saving an erasure fails", async () => {
      const engine = new LoyaltyEngine(makeProgram());
      let fail = false;
      let duringSave: (() => Promise<unknown>) | undefined;
      let revision = 0;
      const service = await CustomerDataService.create({
        engine, persistEngine: () => undefined,
        store: {
          load: async () => undefined, clear: async () => undefined, close: async () => undefined,
          save: async () => {
            if (!fail) return ++revision;
            fail = false;
            await duringSave?.();
            throw new Error("disk full");
          }
        } as unknown as AsyncStateStore<CustomerDataState>
      });
      for (const id of ["gone", "stays"]) await service.upsertProfile({ member_id: id, email: `${id}@example.test`, consent: { marketing: true } });
      engine.eraseMember("gone");
      duringSave = () => service.setMarketingConsent("stays", false, "admin");
      fail = true;
      await expect(service.forgetMembers(new Set(["gone"]))).rejects.toThrow("disk full");
      expect(service.holdsDetails("gone")).toBe(true);
      expect(service.profile("stays")?.consent.marketing).toBe(false);
      await service.forgetMembers(new Set(["gone"]));
      expect(service.holdsDetails("gone")).toBe(false);
    });

    it("does not report an erasure as finished while it is still being saved", async () => {
      const engine = new LoyaltyEngine(makeProgram());
      let revision = 0;
      let reject: ((error: Error) => void) | undefined;
      let hold = false;
      const service = await CustomerDataService.create({
        engine, persistEngine: () => undefined,
        store: {
          load: async () => undefined, clear: async () => undefined, close: async () => undefined,
          save: async () => {
            if (!hold) return ++revision;
            hold = false;
            return new Promise((_resolve, fail) => { reject = fail; });
          }
        } as unknown as AsyncStateStore<CustomerDataState>
      });
      await service.upsertProfile({ member_id: "gone", email: "gone@example.test" });
      engine.eraseMember("gone");
      hold = true;
      const first = service.forgetMembers(new Set(["gone"]));
      const failed = expect(first).rejects.toThrow("disk full");
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(service.holdsDetails("gone")).toBe(true);
      let secondDone = false;
      const second = service.forgetMembers(new Set(["gone"])).then(() => { secondDone = true; });
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(secondDone).toBe(false);
      const before = revision;
      reject!(new Error("disk full"));
      await failed;
      await second;
      expect(revision).toBe(before + 1);
      expect(service.holdsDetails("gone")).toBe(false);
    });
  });

  describe("marketing consent on the profile and the member record", () => {
    const setup = async (databasePath: string, reset = true) => createDemoPlatform({ databasePath, reset, seed: false });
    const recorded = ({ customerData, engine }: Awaited<ReturnType<typeof setup>>, id: string) => ({
      profile: customerData.profile(id)?.consent.marketing,
      member: engine.member(id)?.attributes?.["marketing_consent"]
    });
    const enrollAtCheckout = ({ engine }: Awaited<ReturnType<typeof setup>>, id: string, attributes: Record<string, unknown>) => engine.enroll({
      context: {
        protocol_version: "1.0", profile: "foodservice/1.0", request_id: id, idempotency_key: id,
        occurred_at: new Date().toISOString(), source: { system: "pos", instance: "test" }
      },
      program_id: engine.getProgramDefinition().program_id, member_id: id,
      identity: { type: "external", value: id, issuer: "pos" }, attributes
    });

    it("changes nothing when the rest of the request is invalid", async () => {
      const directory = mkdtempSync(join(tmpdir(), "lip-consent-invalid-"));
      const platform = await setup(join(directory, "reference.db"));
      try {
        await platform.customerData.upsertProfile({ member_id: "ana", consent: { marketing: false } });
        const invalid = { marketing: true, source: "x".repeat(101) };
        await expect(platform.customerData.upsertProfile({ member_id: "ana", consent: invalid })).rejects.toThrow();
        await expect(platform.customerData.upsertProfile({ member_id: "ana", consent: { marketing: "yes" as unknown as boolean } })).rejects.toThrow();
        await expect(platform.customerData.upsertProfile({ member_id: "new", consent: invalid })).rejects.toThrow();
        expect((await platform.customerData.importMembers({ idempotency_key: "bad", rows: [{ member_id: "ana", consent: invalid }] })).status).toBe("failed");
        expect(recorded(platform, "ana")).toEqual({ profile: false, member: false });
        expect(platform.engine.member("new")).toBeUndefined();
      } finally {
        await platform.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("keeps an answer given at checkout, and does not turn silence into a no", async () => {
      const directory = mkdtempSync(join(tmpdir(), "lip-consent-default-"));
      const platform = await setup(join(directory, "reference.db"));
      try {
        enrollAtCheckout(platform, "agreed", { marketing_consent: true });
        await platform.customerData.upsertProfile({ member_id: "agreed", phone: "+15555550101" });
        expect(recorded(platform, "agreed")).toEqual({ profile: true, member: true });

        await platform.customerData.importMemberCsv({ idempotency_key: "silent", csv: "member_id,email\nsilent,silent@example.test" });
        expect(platform.customerData.profile("silent")?.consent).toMatchObject({ marketing: false, source: "not_asked" });
        expect(recorded(platform, "silent").member).toBeUndefined();
      } finally {
        await platform.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("takes consent only from the consent field, not from free-form attributes", async () => {
      const directory = mkdtempSync(join(tmpdir(), "lip-consent-attributes-"));
      const platform = await setup(join(directory, "reference.db"));
      try {
        await platform.customerData.upsertProfile({ member_id: "api", attributes: { marketing_consent: true, seat: "bar" } });
        await platform.customerData.importMemberCsv({ idempotency_key: "csv", csv: 'member_id,attributes_json\ncsv,"{""marketing_consent"":true}"' });
        for (const id of ["api", "csv"]) {
          expect(recorded(platform, id)).toEqual({ profile: false, member: undefined });
          expect(platform.customerData.profile(id)?.attributes).not.toHaveProperty("marketing_consent");
        }
        expect(platform.engine.member("api")?.attributes).toMatchObject({ seat: "bar" });
      } finally {
        await platform.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("lets a closed account say no, but not yes", async () => {
      const directory = mkdtempSync(join(tmpdir(), "lip-consent-closed-"));
      const platform = await setup(join(directory, "reference.db"));
      try {
        for (const id of ["admin", "api"]) await platform.customerData.upsertProfile({ member_id: id, consent: { marketing: true } });
        platform.engine.cancelMember("admin");
        platform.engine.cancelMember("api");
        await platform.customerData.setMarketingConsent("admin", false, "admin");
        await platform.customerData.upsertProfile({ member_id: "api", consent: { marketing: false } });
        expect(recorded(platform, "admin")).toEqual({ profile: false, member: false });
        expect(recorded(platform, "api")).toEqual({ profile: false, member: false });
        await expect(platform.customerData.setMarketingConsent("admin", true, "admin")).rejects.toMatchObject({ status: 409 });

        platform.engine.eraseMember("admin");
        await expect(platform.customerData.setMarketingConsent("admin", false, "admin")).rejects.toMatchObject({ status: 409 });
        expect(platform.engine.inspectMemberErasure("admin").erased).toBe(true);
      } finally {
        await platform.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("settles older records that disagree at startup, and a no wins", async () => {
      const directory = mkdtempSync(join(tmpdir(), "lip-consent-repair-"));
      const databasePath = join(directory, "reference.db");
      const before = await setup(databasePath);
      for (const [id, marketing] of [["refused", false], ["agreed", true], ["mixed", true]] as const) {
        await before.customerData.upsertProfile({ member_id: id, consent: { marketing, source: "web-form", updated_at: "2026-03-01T00:00:00.000Z" } });
      }
      // Earlier versions changed only the profile.
      const state = before.engine.exportState();
      for (const [, member] of state.members) {
        if (member.member_id === "refused") member.attributes = { marketing_consent: true };
        else if (member.member_id === "mixed") member.attributes = { marketing_consent: false };
        else delete member.attributes;
      }
      before.store.save(state);
      await before.close();

      const after = await setup(databasePath, false);
      try {
        expect(recorded(after, "refused")).toEqual({ profile: false, member: false });
        expect(recorded(after, "agreed")).toEqual({ profile: true, member: true });
        expect(recorded(after, "mixed")).toEqual({ profile: false, member: false });
        // How and when a guest refused is evidence, so it is never rewritten.
        expect(after.customerData.profile("refused")?.consent).toEqual({ marketing: false, source: "web-form", updated_at: "2026-03-01T00:00:00.000Z" });
        expect(after.customerData.profile("mixed")?.consent.source).toBe("settled");
      } finally {
        await after.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });
});
