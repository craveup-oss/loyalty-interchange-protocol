import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { RunningServer } from "@loyalty-interchange/server";
import { startMockServer } from "../../packages/cli/src/mock.js";
import { createLipMcpServer } from "../../packages/mcp/src/server.js";
import { WorkspaceClient, workspaceConnection, type SetupAnswers } from "../../packages/mcp/src/workspace.js";

const answers = {
  restaurant_name: "Corner Coffee",
  currency: "USD",
  model: "stamps",
  reward_threshold: 10,
  reward: { name: "Free coffee", type: "free_item", value_minor_units: 600 },
  typical_order_minor_units: 550
};
let running: RunningServer;
let client: Client;
const previousUrl = process.env.LIP_BASE_URL;

async function tool(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  return (result.content as Array<{ text: string }>)[0]!.text;
}

beforeAll(async () => {
  running = await startMockServer({ host: "127.0.0.1", port: 0, apiKey: "lip-dev-key" });
  process.env.LIP_BASE_URL = running.url;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "1.0.0" });
  await createLipMcpServer().connect(serverTransport);
  await client.connect(clientTransport);
});
afterAll(async () => {
  if (previousUrl === undefined) delete process.env.LIP_BASE_URL;
  else process.env.LIP_BASE_URL = previousUrl;
  await client.close();
  await running.close();
});

describe("the workspace address", () => {
  it("is refused when it holds a password, without repeating it", () => {
    for (const address of ["http://owner:hunter2@127.0.0.1:3210", "https://hunter2@loyalty.example.test"]) {
      const connect = () => workspaceConnection({ LIP_BASE_URL: address, LIP_API_KEY: "key" });
      expect(connect).toThrow(/LIP_BASE_URL must not hold a user name or password/);
      expect(connect).not.toThrow(/hunter2/);
    }
  });
});

describe("operating a workspace through MCP", () => {
  it("drafts from plain answers but leaves the live program alone", async () => {
    expect(await tool("lip_workspace_status")).toContain("6 (built-in samples)");
    expect(await tool("lip_workspace_status")).toContain('"reward_id":"five-off"');
    expect(await tool("lip_preview_program", answers)).toContain("Orders to first reward: 10");
    expect(await tool("lip_workspace_status")).toContain("Unpublished draft: none");

    expect(await tool("lip_draft_program", answers)).toContain("NOT live");
    const status = await tool("lip_workspace_status");
    expect(status).toContain("Live program: Demo Foodservice Rewards");
    expect(status).toContain("Unpublished draft: version");
    expect(await tool("lip_draft_program", answers)).toContain("Not saved");
    expect(await tool("lip_draft_program", { ...answers, replace_draft: true })).toContain("Draft saved");
  });

  it("does not overwrite a draft that appeared while it was working", async () => {
    let raced = false;
    const racing: typeof fetch = async (input, init) => {
      if (init?.method === "PUT" && !raced) {
        raced = true;
        await tool("lip_draft_program", { ...answers, restaurant_name: "Other Agent", replace_draft: true });
      }
      return fetch(input, init);
    };
    const workspace = new WorkspaceClient(workspaceConnection(), racing);
    expect(await workspace.draft(answers as SetupAnswers, true)).toMatch(/^Not saved\..*changed/);
    const snapshot = await fetch(`${running.url}/admin/api/v1/snapshot`, {
      headers: { authorization: "Bearer lip-dev-key" }
    }).then((response) => response.json()) as any;
    expect(snapshot.program_management.draft.program.name).toBe("Other Agent Rewards");
  });

  it("offers no way to publish", async () => {
    const { tools } = await client.listTools();
    expect(tools.find(({ name }) => name === "lip_draft_program")?.description).toContain("REPLACES THE WHOLE PROGRAM");
    expect(tools.map(({ name }) => name).filter((name) => /publish/.test(name))).toEqual([]);
  });

  it("returns the server's explanation for unusable answers", async () => {
    expect(await tool("lip_preview_program", { ...answers, reward_threshold: 0 }))
      .toContain("reward_threshold must be a whole number");
  });

  it("never guesses a key or sends one over plain HTTP to another host", () => {
    expect(workspaceConnection({}).apiKey).toBe("lip-dev-key");
    expect(() => workspaceConnection({ LIP_BASE_URL: "http://lip.example", LIP_API_KEY: "secret-key" }))
      .toThrow(/https/);
    expect(() => workspaceConnection({ LIP_BASE_URL: "https://lip.example" })).toThrow(/LIP_API_KEY/);
  });
});
