import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assistantStatus } from "../../packages/mcp/src/assistant-status.js";
import { createLipMcpServer } from "../../packages/mcp/src/server.js";
import { GUEST_TOOLS, referenceOf, startGuestWorkspace, type GuestWorkspace } from "../guest-workspace.js";

let workspace: GuestWorkspace;
const assistant: GuestWorkspace["assistant"] = (...args) => workspace.assistant(...args);
const admin: GuestWorkspace["admin"] = (...args) => workspace.admin(...args);

beforeAll(async () => {
  workspace = await startGuestWorkspace();
});
afterAll(() => workspace.close());

const snapshot = () => workspace.snapshot();
const keyFor: GuestWorkspace["keyFor"] = (...args) => workspace.keyFor(...args);

describe("read-only mode", () => {
  it("hides every tool that writes and keeps the guest tools", async () => {
    const { client, tool } = await assistant({ LIP_MCP_READ_ONLY: "true" });
    const { tools } = await client.listTools();
    const names = tools.map(({ name }) => name);
    expect(names).not.toContain("lip_draft_program");
    expect(names).not.toContain("lip_add_reward_draft");
    expect(names).toContain("lip_list_rewards");
    expect(names).toEqual(expect.arrayContaining(GUEST_TOOLS));
    expect(tools.filter(({ annotations }) => annotations?.readOnlyHint !== true)).toEqual([]);
    expect(client.getInstructions()).not.toContain("lip_draft_program");
    expect(client.getInstructions()).not.toContain("lip_add_reward_draft");
    expect(await tool("lip_draft_program", {})).toMatch(/not found/i);
    expect(await tool("lip_add_reward_draft", {})).toMatch(/not found/i);
    expect(await tool("lip_week_summary")).toContain("Last 7 days");
  });

  it("marks every writing tool, so a new one cannot slip past the switch", async () => {
    const { client } = await assistant();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(17);
    expect(tools.filter(({ annotations }) => annotations?.readOnlyHint !== true).map(({ name }) => name)).toEqual(["lip_add_reward_draft", "lip_draft_program"]);
    expect(tools.find(({ name }) => name === "lip_add_reward_draft")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.find(({ name }) => name === "lip_draft_program")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("refuses to start on a switch value it cannot read", () => {
    expect(() => createLipMcpServer({ LIP_MCP_READ_ONLY: "ture" })).toThrow(/LIP_MCP_READ_ONLY/);
  });
});

describe("what each kind of key can do", () => {
  const answers = {
    restaurant_name: "Corner Coffee", currency: "USD", model: "stamps", reward_threshold: 10,
    reward: { name: "Free coffee", type: "free_item", value_minor_units: 600 }, typical_order_minor_units: 550
  };

  it("lets a viewer key read guests but not preview or draft", async () => {
    const { secret } = await keyFor("viewer");
    const { tool } = await assistant({ LIP_API_KEY: secret, LIP_MCP_READ_ONLY: "true" });
    expect(await tool("lip_guests_worth_a_look")).toContain(`<guest_text>Maya</guest_text> (reference ${referenceOf("maya-chen")})`);
    expect(await tool("lip_workspace_status")).toContain("Guests:");
    expect(await tool("lip_preview_program", answers)).toContain("This key is not allowed to preview or save a draft");
    expect((await admin("program/draft", "PUT", { program: {}, expected_draft_version: 0 }, secret)).status).toBe(403);
    expect((await admin("members/consent", "POST", { member_id: "ben-walsh", marketing: true }, secret)).status).toBe(403);

    // The key itself can still read every guest's contact details from the server; only the tools hold them back.
    const everything = await admin("snapshot", "GET", undefined, secret);
    expect(everything.status).toBe(200);
    expect(JSON.stringify(await everything.json())).toContain("avery@example.test");
    const profiles = await fetch(`${workspace.url}/platform/v1/members`, { headers: { authorization: `Bearer ${secret}` } });
    expect(profiles.status).toBe(200);
    expect(JSON.stringify(await profiles.json())).toContain("1985-09-30");
  });

  it("lets an operator key draft but not publish, and a good deal more than draft", async () => {
    const { secret } = await keyFor("operator");
    const { tool } = await assistant({ LIP_API_KEY: secret });
    expect(await tool("lip_draft_program", answers)).toContain("Draft saved");
    const draft = (await snapshot()).program_management!.draft!;
    expect((await admin("program/publish", "POST", { expected_draft_version: draft.version }, secret)).status).toBe(403);
    expect((await admin("access/api-keys", "POST", { name: "another", role: "owner" }, secret)).status).toBe(403);

    // The same key can change a guest's marketing answer and erase a guest.
    expect((await admin("members/consent", "POST", { member_id: "theo-lindgren", marketing: false }, secret)).status).toBe(200);
    expect((await admin("members/erase", "POST", { member_id: "theo-lindgren" }, secret)).status).toBe(200);
    expect((await admin("program/draft", "DELETE", {}, secret)).status).toBe(200);
  });

  it("explains a wrong key and a one-location key in plain words", async () => {
    expect(await (await assistant({ LIP_API_KEY: "not-a-real-key" })).tool("lip_week_summary"))
      .toContain("OpenRegulars did not accept this key");
    const { secret } = await keyFor("viewer", { allowed_location_ids: ["main-street"] });
    expect(await (await assistant({ LIP_API_KEY: secret })).tool("lip_guests_worth_a_look"))
      .toContain("Guest tools need a key that covers every location");
  });

  it("leaves a last-used time on the key, which Admin can show", async () => {
    const { secret, keyId } = await keyFor("viewer");
    const find = async () => (await snapshot()).access_control!.api_keys.find(({ key_id }) => key_id === keyId)!;
    expect(assistantStatus(await find(), new Date()).state).toBe("never-used");
    await (await assistant({ LIP_API_KEY: secret })).tool("lip_week_summary");
    const status = assistantStatus(await find(), new Date());
    expect(status.state).toBe("working");
    expect(status.lastUsedAt).toBeDefined();
  });
});
