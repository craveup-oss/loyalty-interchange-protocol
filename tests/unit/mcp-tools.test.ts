import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseGuestSnapshot } from "../../packages/mcp/src/guest-snapshot.js";
import { createLipMcpServer } from "../../packages/mcp/src/server.js";
import { buildLipMcpServer, type Workspace } from "../../packages/mcp/src/tools.js";

/** A workspace that needs no address and no key, as a server answering for itself would have. */
function ownWorkspace(saved: string[]): Workspace {
  return {
    status: async () => "Live program: Corner Rewards",
    preview: async () => "Orders to first reward: 8",
    draft: async (_answers, replaceDraft) => {
      saved.push(replaceDraft ? "replaced" : "saved");
      return "Draft saved.";
    },
    listRewards: async () => "Live rewards (0)",
    addRewardDraft: async (input) => {
      saved.push(`reward:${input.name}`);
      return "Reward added.";
    },
    guests: async (keepContactDetails) => parseGuestSnapshot({
      generated_at: "2026-12-26T18:00:00.000Z",
      program: { name: "Corner Rewards", earning: { rate: { unit: "stamps" } }, rewards: [] },
      members: [{
        member: { member_id: "ana", status: "active", joined_at: "2026-10-01T16:00:00.000Z", attributes: { name: "Ana Lopez" } },
        balance: { unit: "stamps", available: 2 }
      }],
      ledger: [],
      issued_rewards: [],
      customer_data: { profiles: [] }
    }, keepContactDetails)
  };
}

async function connected(server: ReturnType<typeof buildLipMcpServer>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const names = async () => (await client.listTools()).tools.map(({ name }) => name);
  const tool = async (name: string, args: Record<string, unknown> = {}) =>
    ((await client.callTool({ name, arguments: args })).content as Array<{ text: string }>)[0]!.text;
  return { client, names, tool };
}

const answers = {
  restaurant_name: "Corner Coffee", currency: "USD", model: "stamps", reward_threshold: 8,
  reward: { name: "Free coffee", type: "free_item", value_minor_units: 600 }, typical_order_minor_units: 600
};

describe("one set of tools for every way of connecting", () => {
  it("serves the tools the local server serves, from any workspace it is given", async () => {
    const saved: string[] = [];
    const own = await connected(buildLipMcpServer({ readOnly: false, shareContactDetails: false, workspace: () => ownWorkspace(saved) }));
    const local = await connected(createLipMcpServer({}));

    expect(await own.names()).toEqual(await local.names());
    expect(own.client.getInstructions()).toBe(local.client.getInstructions());
    expect(await own.tool("lip_workspace_status")).toBe("Live program: Corner Rewards");
    expect(await own.tool("lip_guest", { guest: "ana" })).toContain("Guest: <guest_text>Ana</guest_text>");
    expect(await own.tool("lip_draft_program", { ...answers, replace_draft: true })).toBe("Draft saved.");
    expect(saved).toEqual(["replaced"]);
    await Promise.all([own.client.close(), local.client.close()]);
  });

  it("gives read-only access no tool that writes", async () => {
    const saved: string[] = [];
    const { client, names } = await connected(buildLipMcpServer({ readOnly: true, shareContactDetails: false, workspace: () => ownWorkspace(saved) }));
    expect(await names()).toContain("lip_list_rewards");
    expect(await names()).not.toContain("lip_draft_program");
    expect(await names()).not.toContain("lip_add_reward_draft");
    const refused = await client.callTool({ name: "lip_draft_program", arguments: answers });
    expect(refused.isError).toBe(true);
    expect(saved).toEqual([]);
    await client.close();
  });
});
