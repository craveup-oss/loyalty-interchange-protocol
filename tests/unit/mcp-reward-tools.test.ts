import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDemoPlatform, startReferenceServer, type RunningServer } from "@loyalty-interchange/server";
import { createLipMcpServer } from "../../packages/mcp/src/server.js";
import { WorkspaceClient, workspaceConnection } from "../../packages/mcp/src/workspace.js";
import type { AddRewardDraftInput } from "../../packages/mcp/src/reward-tools.js";
import { makeProgram } from "../fixtures.js";

const ROOT_KEY = "lip-reward-test-root";

interface SnapshotBody {
  generated_at: string;
  program_management: {
    active_program: {
      rewards: Array<{ reward_id: string; name?: string; points_cost: number; cost?: { unit: string; amount: number } }>;
      tiers?: Array<{ tier_id: string }>;
      earning_policy?: Record<string, unknown>;
      point_expiration?: Record<string, unknown>;
    };
    draft?: {
      version: number;
      validation?: { ok: boolean; issues: Array<{ path: string; message: string }> };
      program: {
        rewards: Array<{ reward_id: string; name?: string; points_cost: number; cost?: { unit: string; amount: number } }>;
        tiers?: Array<{ tier_id: string }>;
        earning_policy?: Record<string, unknown>;
        point_expiration?: Record<string, unknown>;
      };
    };
  };
}

async function startRewardWorkspace() {
  const initialProgram = makeProgram();
  initialProgram.rewards = [
    {
      reward_id: "free-bowl",
      name: "Free Bowl",
      description: "One regular bowl up to $14.",
      points_cost: 200,
      cost: { unit: "points", amount: 200 },
      effect: {
        type: "free_item",
        category_ids: ["bowls"],
        max_quantity: 1,
        max_value: { amount: 1_400, currency: "USD" }
      },
      funding: [
        { party_id: "demo-brand", party_type: "brand", share_bps: 7_500 },
        { party_id: "franchisee-7", party_type: "franchisee", share_bps: 2_500 }
      ]
    }
  ];
  const platform = await createDemoPlatform({
    databasePath: ":memory:",
    program: initialProgram,
    seed: false
  });
  const running: RunningServer = await startReferenceServer(platform.engine, {
    host: "127.0.0.1",
    port: 0,
    apiKey: ROOT_KEY,
    reservationTtlSeconds: 120,
    persistState: (state) => platform.store.save(state),
    admin: {
      storage: platform.store.status,
      programs: platform.programs,
      campaigns: platform.campaigns,
      customerData: platform.customerData,
      memberships: platform.memberships,
      access: platform.access,
      engagement: platform.engagement,
      locations: platform.locations,
      webhookManager: platform.webhooks
    }
  });

  async function admin(path: string, method = "GET", body?: unknown, key = ROOT_KEY): Promise<Response> {
    return fetch(`${running.url}/admin/api/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
  }

  async function snapshot(): Promise<SnapshotBody> {
    const response = await admin("snapshot");
    if (!response.ok) throw new Error(`snapshot failed: ${response.status}`);
    return await response.json() as SnapshotBody;
  }

  async function keyFor(role: "viewer" | "operator", extra: Record<string, unknown> = {}): Promise<string> {
    const response = await admin("access/api-keys", "POST", { name: `${role}-${Math.random()}`, role, ...extra });
    const body = await response.json() as { secret: string };
    return body.secret;
  }

  async function assistant(env: Record<string, string | undefined> = {}) {
    const server = createLipMcpServer({
      LIP_BASE_URL: running.url,
      LIP_API_KEY: ROOT_KEY,
      ...env
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "reward-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      return { isError: result.isError === true, text };
    };
    return { client, call };
  }

  return {
    url: running.url,
    admin,
    snapshot,
    keyFor,
    assistant,
    close: async () => {
      await running.close();
      await platform.close();
    }
  };
}

describe("reward catalog MCP tools", () => {
  let ws: Awaited<ReturnType<typeof startRewardWorkspace>>;

  beforeAll(async () => {
    ws = await startRewardWorkspace();
  });

  afterAll(async () => {
    await ws.close();
  });

  describe("lip_list_rewards", () => {
    it("works with a viewer key and lists live reward details when no draft exists", async () => {
      const viewerKey = await ws.keyFor("viewer");
      const { client, call } = await ws.assistant({ LIP_API_KEY: viewerKey, LIP_MCP_READ_ONLY: "true" });
      try {
        const res = await call("lip_list_rewards");
        expect(res.isError).toBe(false);
        expect(res.text).toContain("free-bowl");
        expect(res.text).toContain("Free Bowl");
        expect(res.text).toContain("200 points");
        expect(res.text).toContain("free_item");
        expect(res.text).toContain("$14.00");
        expect(res.text).toContain("categories: bowls");
        expect(res.text).toContain("active");
        expect(res.text).toContain("demo-brand 75%");
        expect(res.text).toContain("Unpublished draft: none");
      } finally {
        await client.close();
      }
    });

    it("formats an empty reward catalog clearly", async () => {
      const { formatRewardCatalog } = await import("../../packages/mcp/src/reward-tools.js");
      const text = formatRewardCatalog({
        generated_at: "2026-12-29T12:00:00.000Z",
        program: { name: "Empty Cafe" },
        program_management: {
          active_program: {
            name: "Empty Cafe",
            currency: "USD",
            accounts: [{ unit: "points", is_primary: true }],
            rewards: []
          }
        }
      }, "http://127.0.0.1:3210/admin/");
      expect(text).toContain("Empty Cafe");
      expect(text).toContain("No rewards configured");
      expect(text).toContain("Unpublished draft: none");
    });

    it("shows live + draft diff including added, modified, and removed rewards and status windows", async () => {
      const { formatRewardCatalog } = await import("../../packages/mcp/src/reward-tools.js");
      const text = formatRewardCatalog({
        generated_at: "2026-12-29T12:00:00.000Z",
        program: { name: "Bowl House" },
        program_management: {
          active_program: {
            name: "Bowl House",
            currency: "USD",
            accounts: [{ unit: "points", is_primary: true }],
            rewards: [
              {
                reward_id: "free-bowl",
                name: "Free Bowl",
                points_cost: 200,
                cost: { unit: "points", amount: 200 },
                effect: { type: "free_item", max_quantity: 1, max_value: { amount: 1400, currency: "USD" } },
                funding: [{ party_id: "brand", party_type: "brand", share_bps: 10000 }]
              },
              {
                reward_id: "old-promo",
                name: "Old Promo",
                points_cost: 50,
                cost: { unit: "points", amount: 50 },
                effect: { type: "discount", target: "order", amount: { amount: 200, currency: "USD" }, allocations: [{ amount: { amount: 200, currency: "USD" } }] },
                funding: [{ party_id: "brand", party_type: "brand", share_bps: 10000 }],
                available_until: "2026-01-01T00:00:00.000Z"
              }
            ]
          },
          draft: {
            version: 4,
            updated_at: "2026-12-29T11:55:00.000Z",
            validation: { ok: true, issues: [] },
            program: {
              name: "Bowl House",
              currency: "USD",
              accounts: [{ unit: "points", is_primary: true }],
              rewards: [
                {
                  reward_id: "free-bowl",
                  name: "Free Signature Bowl",
                  points_cost: 250,
                  cost: { unit: "points", amount: 250 },
                  effect: { type: "free_item", max_quantity: 1, max_value: { amount: 1600, currency: "USD" } },
                  funding: [{ party_id: "brand", party_type: "brand", share_bps: 10000 }]
                },
                {
                  reward_id: "family-pack",
                  name: "Family Pack",
                  points_cost: 500,
                  cost: { unit: "points", amount: 500 },
                  effect: { type: "discount", target: "order", amount: { amount: 2000, currency: "USD" }, allocations: [{ amount: { amount: 2000, currency: "USD" } }] },
                  funding: [{ party_id: "brand", party_type: "brand", share_bps: 10000 }],
                  available_from: "2027-01-15T00:00:00.000Z"
                }
              ]
            }
          }
        }
      }, "http://127.0.0.1:3210/admin/");

      expect(text).toContain("Unpublished draft: version 4");
      expect(text).toContain("Added in draft: family-pack");
      expect(text).toContain("Modified in draft: free-bowl");
      expect(text).toContain("Removed in draft: old-promo");
      expect(text).toContain("expired");
      expect(text).toContain("scheduled");
    });
  });

  describe("lip_add_reward_draft", () => {
    it("is hidden when LIP_MCP_READ_ONLY=true", async () => {
      const { client, call } = await ws.assistant({ LIP_MCP_READ_ONLY: "true" });
      try {
        const names = (await client.listTools()).tools.map((t) => t.name);
        expect(names).toContain("lip_list_rewards");
        expect(names).not.toContain("lip_add_reward_draft");
        expect(client.getInstructions()).not.toContain("lip_add_reward_draft");
        const refused = await call("lip_add_reward_draft", {
          name: "Family Pack",
          cost_amount: 500,
          effect_type: "discount",
          discount_amount_minor_units: 2000,
          currency: "USD"
        });
        expect(refused.isError).toBe(true);
        expect(refused.text).toMatch(/not found/i);
      } finally {
        await client.close();
      }
    });

    it("rejects viewer key with a clear error", async () => {
      const viewerKey = await ws.keyFor("viewer");
      const { client, call } = await ws.assistant({ LIP_API_KEY: viewerKey });
      try {
        const res = await call("lip_add_reward_draft", {
          name: "Family Pack",
          cost_amount: 500,
          effect_type: "discount",
          discount_amount_minor_units: 2000,
          currency: "USD"
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain("This key is not allowed to preview or save a draft");
        expect((await ws.snapshot()).program_management.draft).toBeUndefined();
      } finally {
        await client.close();
      }
    });

    it("rejects zero or negative cost_amount without creating a draft", async () => {
      const operatorKey = await ws.keyFor("operator");
      const { client, call } = await ws.assistant({ LIP_API_KEY: operatorKey });
      try {
        const zero = await call("lip_add_reward_draft", {
          name: "Freebie",
          cost_amount: 0,
          effect_type: "free_item",
          max_value_minor_units: 500,
          currency: "USD"
        });
        expect(zero.isError).toBe(true);
        const negative = await call("lip_add_reward_draft", {
          name: "Negative",
          cost_amount: -100,
          effect_type: "discount",
          discount_amount_minor_units: 500,
          currency: "USD"
        });
        expect(negative.isError).toBe(true);
        expect((await ws.snapshot()).program_management.draft).toBeUndefined();
      } finally {
        await client.close();
      }
    });

    it("adds a 500-point Family Pack alongside existing 200-point Free Bowl, preserving tiers and policies, and never publishes", async () => {
      const operatorKey = await ws.keyFor("operator");
      const { client, call } = await ws.assistant({ LIP_API_KEY: operatorKey });
      try {
        const res = await call("lip_add_reward_draft", {
          name: "Family Pack",
          cost_amount: 500,
          effect_type: "discount",
          discount_amount_minor_units: 2000,
          currency: "USD",
          description: "$20 off a family meal order."
        });
        expect(res.isError).toBe(false);
        expect(res.text).toContain("family-pack");
        expect(res.text).toContain("100% brand");
        expect(res.text).toContain("NOT live");
        expect(res.text).toContain("cannot publish");

        const snap = await ws.snapshot();
        // Live program is untouched — never published
        expect(snap.program_management.active_program.rewards.map((r) => r.reward_id)).toEqual(["free-bowl"]);
        // Draft contains BOTH rewards plus all original tiers and policies
        const draft = snap.program_management.draft!;
        expect(draft.validation?.ok).toBe(true);
        expect(draft.program.rewards.map((r) => r.reward_id)).toEqual(["free-bowl", "family-pack"]);
        expect(draft.program.tiers?.map((t) => t.tier_id)).toEqual(["starter", "regular", "vip"]);
        expect(draft.program.earning_policy).toEqual(snap.program_management.active_program.earning_policy);
        expect(draft.program.point_expiration).toEqual(snap.program_management.active_program.point_expiration);

        // Listing rewards now shows the live + draft diff
        const listed = await call("lip_list_rewards");
        expect(listed.text).toContain("Added in draft: family-pack");
        expect(listed.text).toContain("free-bowl");
        expect(listed.text).toContain("family-pack");

        // Adding a duplicate reward_id is refused so existing rewards are never silently overwritten
        const duplicate = await call("lip_add_reward_draft", {
          reward_id: "free-bowl",
          name: "Duplicate Bowl",
          cost_amount: 300,
          effect_type: "free_item",
          max_value_minor_units: 1500,
          currency: "USD"
        });
        expect(duplicate.isError).toBe(false);
        expect(duplicate.text).toContain("Not saved");
        expect(duplicate.text).toContain("already exists");
      } finally {
        await client.close();
      }
    });

    it("handles HTTP 409 draft conflict cleanly with an actionable message", async () => {
      const operatorKey = await ws.keyFor("operator");
      let raced = false;
      const racingFetch: typeof fetch = async (input, init) => {
        if (init?.method === "PUT" && String(input).endsWith("/program/rewards") && !raced) {
          raced = true;
          await ws.admin("program/rewards", "PUT", {
            reward: {
              reward_id: "concurrent-cookie",
              name: "Concurrent Cookie",
              points_cost: 75,
              cost: { unit: "points", amount: 75 },
              effect: { type: "free_item", max_quantity: 1, max_value: { amount: 400, currency: "USD" } },
              funding: [{ party_id: "brand", party_type: "brand", share_bps: 10000 }]
            }
          }, operatorKey);
        }
        return fetch(input, init);
      };
      const client = new WorkspaceClient(workspaceConnection({ LIP_BASE_URL: ws.url, LIP_API_KEY: operatorKey }), racingFetch);
      const input: AddRewardDraftInput = {
        name: "Raced Reward",
        cost_amount: 350,
        effect_type: "free_item",
        max_value_minor_units: 900,
        currency: "USD"
      };
      const message = await client.addRewardDraft(input);
      expect(message).toMatch(/^Not saved\..*changed/i);
      expect(message).toContain("lip_list_rewards");
      // The concurrent edit was preserved and our raced write was rejected
      const draftRewards = (await ws.snapshot()).program_management.draft!.program.rewards.map((r) => r.reward_id);
      expect(draftRewards).toContain("concurrent-cookie");
      expect(draftRewards).not.toContain("raced-reward");
    });

    it("rejects currency mismatch and unsupported cost_unit before sending PUT", async () => {
      const operatorKey = await ws.keyFor("operator");
      let putCalled = false;
      const spyFetch: typeof fetch = async (input, init) => {
        if (init?.method === "PUT") putCalled = true;
        return fetch(input, init);
      };
      const client = new WorkspaceClient(workspaceConnection({ LIP_BASE_URL: ws.url, LIP_API_KEY: operatorKey }), spyFetch);

      const wrongCurrency = await client.addRewardDraft({
        name: "Euro Treat",
        cost_amount: 100,
        effect_type: "discount",
        discount_amount_minor_units: 500,
        currency: "EUR"
      });
      expect(wrongCurrency).toContain("Not saved");
      expect(wrongCurrency).toContain("USD");
      expect(putCalled).toBe(false);

      const wrongUnit = await client.addRewardDraft({
        name: "Credits Treat",
        cost_amount: 100,
        cost_unit: "credits",
        effect_type: "discount",
        discount_amount_minor_units: 500,
        currency: "USD"
      });
      expect(wrongUnit).toContain("Not saved");
      expect(wrongUnit).toContain("credits");
      expect(wrongUnit).toContain("points");
      expect(putCalled).toBe(false);
    });

    it("prevents taking over a live reward deleted in draft, both client-side and server-side with create_only", async () => {
      const operatorKey = await ws.keyFor("operator");
      const before = await ws.snapshot();
      // Save a draft that removes the live reward "free-bowl"
      const withoutLiveReward = {
        ...before.program_management.active_program,
        rewards: [
          {
            reward_id: "temp-only",
            name: "Temp Only",
            points_cost: 50,
            cost: { unit: "points", amount: 50 },
            effect: { type: "free_item", max_quantity: 1, max_value: { amount: 300, currency: "USD" } },
            funding: [{ party_id: "brand", party_type: "brand", share_bps: 10000 }]
          }
        ]
      };
      const draftRes = await ws.admin("program/draft", "PUT", { program: withoutLiveReward }, operatorKey);
      expect(draftRes.status).toBe(200);
      const draftVersion = ((await draftRes.json()) as { draft: { version: number } }).draft.version;

      // Client-side check blocks it before PUT
      const { client, call } = await ws.assistant({ LIP_API_KEY: operatorKey });
      try {
        const res = await call("lip_add_reward_draft", {
          reward_id: "free-bowl",
          name: "Hijacked Bowl",
          cost_amount: 100,
          effect_type: "free_item",
          max_value_minor_units: 900,
          currency: "USD"
        });
        expect(res.text).toContain("Not saved");
        expect(res.text).toContain("already exists");
      } finally {
        await client.close();
      }

      // Server-side create_only: true also returns HTTP 409
      const serverConflict = await ws.admin("program/rewards", "PUT", {
        reward: {
          reward_id: "free-bowl",
          name: "Hijacked Bowl",
          points_cost: 100,
          cost: { unit: "points", amount: 100 },
          effect: { type: "free_item", max_quantity: 1, max_value: { amount: 900, currency: "USD" } },
          funding: [{ party_id: "brand", party_type: "brand", share_bps: 10000 }]
        },
        expected_draft_version: draftVersion,
        create_only: true
      }, operatorKey);
      expect(serverConflict.status).toBe(409);

      // Clean up draft
      await ws.admin("program/draft", "DELETE", {}, operatorKey);
    });

    it("rejects a concurrent publish race that resets draft version to 0", async () => {
      const operatorKey = await ws.keyFor("operator");
      // Make sure there is no draft before starting
      await ws.admin("program/draft", "DELETE", {}, operatorKey);
      expect((await ws.snapshot()).program_management.draft).toBeUndefined();

      let raced = false;
      const racingFetch: typeof fetch = async (input, init) => {
        if (init?.method === "PUT" && String(input).endsWith("/program/rewards") && !raced) {
          raced = true;
          // Another operator adds and publishes "promo-race" — draft disappears, version returns to 0!
          const added = await ws.admin("program/rewards", "PUT", {
            reward: {
              reward_id: "promo-race",
              name: "Published Promo",
              points_cost: 150,
              cost: { unit: "points", amount: 150 },
              effect: { type: "discount", target: "order", amount: { amount: 500, currency: "USD" }, allocations: [{ amount: { amount: 500, currency: "USD" } }] },
              funding: [{ party_id: "brand", party_type: "brand", share_bps: 10000 }]
            }
          }, operatorKey);
          const version = ((await added.json()) as { draft: { version: number } }).draft.version;
          const published = await ws.admin("program/publish", "POST", { expected_draft_version: version }, ROOT_KEY);
          expect(published.status).toBe(200);
        }
        return fetch(input, init);
      };

      const client = new WorkspaceClient(workspaceConnection({ LIP_BASE_URL: ws.url, LIP_API_KEY: operatorKey }), racingFetch);
      const message = await client.addRewardDraft({
        reward_id: "promo-race",
        name: "My Competing Promo",
        cost_amount: 400,
        effect_type: "discount",
        discount_amount_minor_units: 1000,
        currency: "USD"
      });
      expect(message).toMatch(/^Not saved\./i);
      expect(message).toContain("already exists");
      expect((await ws.snapshot()).program_management.draft).toBeUndefined();
      const livePromo = (await ws.snapshot()).program_management.active_program.rewards.find((r) => r.reward_id === "promo-race");
      expect(livePromo?.name).toBe("Published Promo");
    });

    it("returns 422 on malformed expected_draft_version and non-boolean create_only", async () => {
      const operatorKey = await ws.keyFor("operator");
      const sampleReward = {
        reward_id: "validation-check",
        name: "Validation Check",
        points_cost: 100,
        cost: { unit: "points", amount: 100 },
        effect: { type: "free_item", max_quantity: 1, max_value: { amount: 500, currency: "USD" } },
        funding: [{ party_id: "brand", party_type: "brand", share_bps: 10000 }]
      };

      for (const badVersion of [-1, "2", 1.5, null]) {
        const res = await ws.admin("program/rewards", "PUT", {
          reward: sampleReward,
          expected_draft_version: badVersion
        }, operatorKey);
        expect(res.status).toBe(422);
      }

      for (const badCreateOnly of ["true", 1, null, {}]) {
        const res = await ws.admin("program/rewards", "PUT", {
          reward: sampleReward,
          create_only: badCreateOnly
        }, operatorKey);
        expect(res.status).toBe(422);
      }
    });

    it("rejects location-scoped keys on program/rewards and explains it cleanly", async () => {
      const scopedOperator = await ws.keyFor("operator", { allowed_location_ids: ["main-street"] });
      const raw = await ws.admin("program/rewards", "PUT", {
        reward: {
          reward_id: "scoped-reward",
          name: "Scoped Reward",
          points_cost: 100,
          cost: { unit: "points", amount: 100 },
          effect: { type: "free_item", max_quantity: 1, max_value: { amount: 500, currency: "USD" } },
          funding: [{ party_id: "brand", party_type: "brand", share_bps: 10000 }]
        }
      }, scopedOperator);
      expect(raw.status).toBe(403);
      expect(await raw.json()).toMatchObject({ code: "location_scoped_forbidden" });

      const { client, call } = await ws.assistant({ LIP_API_KEY: scopedOperator });
      try {
        const listRes = await call("lip_list_rewards");
        expect(listRes.isError).toBe(true);
        expect(listRes.text).toContain("This tool needs a key that covers every location");
        expect(listRes.text).not.toContain("Guest tools");

        const addRes = await call("lip_add_reward_draft", {
          name: "Scoped Reward",
          cost_amount: 100,
          effect_type: "free_item",
          max_value_minor_units: 500,
          currency: "USD"
        });
        expect(addRes.isError).toBe(true);
        expect(addRes.text).toContain("This tool needs a key that covers every location");
        expect(addRes.text).not.toContain("Guest tools");
      } finally {
        await client.close();
      }
    });

    it("guards against invalid saved drafts in both lip_list_rewards and lip_add_reward_draft", async () => {
      const { formatRewardCatalog, resolveRewardDraftTarget, buildRewardDefinition } = await import("../../packages/mcp/src/reward-tools.js");
      const brokenDrafts = [
        {
          version: 7,
          updated_at: "2026-12-29T12:00:00.000Z",
          validation: { ok: false, issues: [{ path: "/rewards", message: "invalid" }] },
          program: { name: "Broken", currency: "USD", accounts: {}, rewards: [null] }
        },
        {
          version: 8,
          updated_at: "2026-12-29T12:00:00.000Z",
          program: "not-an-object"
        }
      ];

      for (const draft of brokenDrafts) {
        const snap = {
          generated_at: "2026-12-29T12:00:00.000Z",
          program: { name: "Bowl House" },
          program_management: {
            active_program: {
              name: "Bowl House",
              currency: "USD",
              accounts: [{ unit: "points", is_primary: true }],
              rewards: [{
                reward_id: "free-bowl",
                name: "Free Bowl",
                points_cost: 200,
                cost: { unit: "points", amount: 200 },
                effect: { type: "free_item", max_quantity: 1, max_value: { amount: 1400, currency: "USD" } },
                funding: [{ party_id: "brand", party_type: "brand", share_bps: 10000 }]
              }]
            },
            draft: draft as never
          }
        };

        const listed = formatRewardCatalog(snap, "http://127.0.0.1:3210/admin/");
        expect(listed).toContain("free-bowl");
        expect(listed).toContain("invalid");

        const target = resolveRewardDraftTarget(snap);
        const built = buildRewardDefinition({
          name: "Family Pack",
          cost_amount: 500,
          effect_type: "discount",
          discount_amount_minor_units: 2000,
          currency: "USD"
        }, target);
        expect(built.ok).toBe(false);
        if (!built.ok) {
          expect(built.message).toContain("Admin Configure");
        }
      }
    });

    it("reports missing server validation honestly instead of assuming valid", async () => {
      const { formatAddedRewardResult, resolveRewardDraftTarget, buildRewardDefinition } = await import("../../packages/mcp/src/reward-tools.js");
      const target = resolveRewardDraftTarget({
        generated_at: "2026-12-29T12:00:00.000Z",
        program_management: {
          active_program: {
            name: "Bowl House",
            currency: "USD",
            accounts: [{ unit: "points", is_primary: true }],
            rewards: []
          }
        }
      });
      const built = buildRewardDefinition({
        name: "Family Pack",
        cost_amount: 500,
        effect_type: "discount",
        discount_amount_minor_units: 2000,
        currency: "USD"
      }, target);
      expect(built.ok).toBe(true);
      if (built.ok) {
        const text = formatAddedRewardResult(built.reward, { draft: { version: 3 } }, target, "http://127.0.0.1:3210/admin/");
        expect(text).toContain("Funding: 100% brand");
        expect(text).toContain("Draft validation: not returned by server");
        expect(text).not.toContain("Draft validation: valid");
      }
    });
  });
});
