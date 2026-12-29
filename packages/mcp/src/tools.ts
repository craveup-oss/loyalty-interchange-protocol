import { schemaRegistry } from "@loyalty-interchange/protocol";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerCampaignTools, type CampaignSnapshot } from "./campaign-tools.js";
import { registerConflictTools } from "./conflict-tools.js";
import { summarizeGuests, type GuestSnapshot } from "./guest-rules.js";
import { registerGiftTools } from "./gift-tools.js";
import { GUEST_TEXT_NOTICE, guestRefs } from "./guest-text.js";
import { registerGuestTools } from "./guest-tools.js";
import { registerInStoreCodeTools } from "./in-store-code-tools.js";
import { registerLifecycleTools } from "./lifecycle-tools.js";
import { registerReferralTools } from "./referral-tools.js";
import {
  registerRewardReadTools,
  registerRewardWriteTools,
  type AddRewardDraftInput
} from "./reward-tools.js";
import { parseOrderSnapshot, registerOrderTools, type OrderSnapshot } from "./order-tools.js";
import { registerReceiptTools } from "./receipt-tools.js";
import { MCP_VERSION } from "./version.js";
import { setupAnswersShape, type SetupAnswers } from "./workspace.js";
import {
  CHECKOUT_FLOW,
  SDK_SNIPPETS,
  listApiOperations,
  readRepoFile,
  validateJsonPayload
} from "./lib.js";

function textResult(body: string) {
  return { content: [{ type: "text" as const, text: body }] };
}

const READ_ONLY = { readOnlyHint: true } as const;

/** What the tools need from a restaurant's OpenRegulars, however it is reached. */
export interface Workspace {
  status(): Promise<string>;
  preview(answers: SetupAnswers): Promise<string>;
  draft(answers: SetupAnswers, replaceDraft: boolean): Promise<string>;
  listRewards(): Promise<string>;
  addRewardDraft(input: AddRewardDraftInput): Promise<string>;
  guests(keepContactDetails: boolean): Promise<GuestSnapshot>;
  orders?(keepContactDetails: boolean): Promise<OrderSnapshot>;
  campaigns?(keepContactDetails: boolean): Promise<CampaignSnapshot>;
}

export interface LipToolOptions {
  /** Leaves out every tool that writes. */
  readOnly: boolean;
  shareContactDetails: boolean;
  workspace: () => Workspace;
  /**
   * Keys the references results use for guests. Leave it out: each server
   * then makes its own, which lasts until the server stops.
   */
  referenceKey?: Uint8Array | undefined;
}

/**
 * Every tool, defined once. The caller connects the result to a transport:
 * stdio for an AI app on the owner's computer, or HTTP from the OpenRegulars
 * server, which passes its own workspace and the caller's access.
 */
export function buildLipMcpServer({ readOnly, shareContactDetails, workspace, referenceKey }: LipToolOptions): McpServer {
  const server = new McpServer(
    { name: "lip", version: MCP_VERSION },
    {
      instructions: [
        "OpenRegulars MCP server.",
        readOnly
          ? "This connection is read-only. To look at a restaurant's program or reward catalog, call lip_workspace_status or lip_list_rewards. lip_preview_program tries out a program without saving it, and needs a key with the operator role. Changes are made by a person in Admin."
          : "To set up or change a restaurant's program, call lip_workspace_status, then lip_preview_program, then lip_draft_program. To inspect or safely add a reward without replacing the whole program, call lip_list_rewards and lip_add_reward_draft. Publishing is always done by a person in Admin.",
        "For questions about guests, call lip_guests_worth_a_look, lip_guest, lip_week_summary and lip_list_issued_rewards. lip_preview_gift_payload previews issued-reward payloads without issuing or sending anything. For separating in-store scan codes from online checkout holds, call lip_check_redemption_conflicts and lip_preview_in_store_token. For debugging orders or reward eligibility, call lip_order_ledger and lip_explain_order. For missed-purchase receipt claims and recent order anomalies, call lip_check_receipt_claim and lip_summarize_unlinked_orders. For campaigns and segments, call lip_list_campaigns, lip_list_segments and lip_preview_segment. For duplicate accounts or locked-out guests, call lip_check_account_conflicts. For read-only merge or account lifecycle rehearsals (suspend, reactivate, close, erase), call lip_plan_member_merge and lip_member_lifecycle_plan. For referral programs, call lip_preview_referral_rules to simulate rules locally and lip_check_referral_eligibility to check an advocate/referee pair. They only read. No tool sends a message, merges accounts, or changes a guest's points or rewards; the owner does that in Admin. Marketing may go only to guests whose marketing answer is yes, and only by email when it is by email only.",
        GUEST_TEXT_NOTICE,
        "Use lip_index and lip_read_doc before implementing loyalty features.",
        "OpenRegulars is a transaction protocol — customer auth lives in the app BFF, not OpenRegulars.",
        "When docs and spec/ disagree, spec/ is canonical."
      ].join(" ")
    }
  );

  server.registerTool(
    "lip_index",
    {
      description: "Return llms.txt — the compact OpenRegulars repo index for agents. Call this first.",
      inputSchema: z.object({}),
      annotations: READ_ONLY
    },
    async () => textResult(await readRepoFile("llms.txt"))
  );

  server.registerTool(
    "lip_read_doc",
    {
      description:
        "Read an allowed doc or spec file from the OpenRegulars repo (docs/, spec/, skills/, examples/typescript/, llms.txt, llms-full.txt).",
      inputSchema: z.object({
        path: z.string().describe("Repo-relative path, e.g. docs/using-lip-with-ai.md")
      }),
      annotations: READ_ONLY
    },
    async ({ path }) => textResult(await readRepoFile(path))
  );

  server.registerTool(
    "lip_list_api_operations",
    {
      description: "List HTTP operations from spec/openapi.yaml with method, path, tag, and summary.",
      inputSchema: z.object({}),
      annotations: READ_ONLY
    },
    async () => textResult(await listApiOperations())
  );

  server.registerTool(
    "lip_list_schemas",
    {
      description: "List JSON schema names accepted by lip validate and lip_validate_json.",
      inputSchema: z.object({}),
      annotations: READ_ONLY
    },
    async () => textResult(Object.keys(schemaRegistry).sort().join("\n"))
  );

  server.registerTool(
    "lip_validate_json",
    {
      description: "Validate a JSON payload string against an OpenRegulars schema (same as lip validate).",
      inputSchema: z.object({
        schema: z.string().describe("Schema name, e.g. FoodserviceOrder"),
        json: z.string().describe("JSON payload string")
      }),
      annotations: READ_ONLY
    },
    async ({ schema, json }) => {
      const result = validateJsonPayload(schema, json);
      if (result.ok) return textResult(`[pass] Valid ${schema}`);
      return textResult(`[fail] ${schema}\n${result.message}`);
    }
  );

  server.registerTool(
    "lip_checkout_flow",
    {
      description: "Return the normative foodservice checkout and refund lifecycle checklist.",
      inputSchema: z.object({}),
      annotations: READ_ONLY
    },
    async () => textResult(CHECKOUT_FLOW)
  );

  server.registerTool(
    "lip_sdk_snippet",
    {
      description:
        "Return a TypeScript SDK snippet for an OpenRegulars operation (enroll, evaluate, accrue, reserve, capture, reverse, adjust, webhook).",
      inputSchema: z.object({
        operation: z.enum([
          "enroll",
          "evaluate",
          "accrue",
          "reserve",
          "capture",
          "reverse",
          "adjust",
          "webhook"
        ])
      }),
      annotations: READ_ONLY
    },
    async ({ operation }) => textResult(SDK_SNIPPETS[operation] ?? "Unknown operation")
  );

  server.registerTool(
    "lip_workspace_status",
    {
      description: "Show the running workspace: live program rules, guest count, and any unpublished draft. Returns no guest details.",
      inputSchema: z.object({}),
      annotations: READ_ONLY
    },
    async () => textResult(await workspace().status())
  );

  server.registerTool(
    "lip_preview_program",
    {
      description: "Simulate a loyalty program from plain answers, for example 'buy 10 coffees, get one free'. Saves nothing.",
      inputSchema: z.object(setupAnswersShape),
      annotations: READ_ONLY
    },
    async (answers) => textResult(await workspace().preview(answers))
  );

  const refs = guestRefs(referenceKey);
  registerGuestTools(
    server,
    { shareContactDetails, refs },
    async () => summarizeGuests(await workspace().guests(shareContactDetails))
  );
  registerGiftTools(
    server,
    { shareContactDetails, refs },
    async () => workspace().guests(shareContactDetails)
  );
  registerInStoreCodeTools(
    server,
    { shareContactDetails, refs },
    async () => workspace().guests(shareContactDetails)
  );

  registerRewardReadTools(server, () => workspace().listRewards());

  const loadOrders = async () => {
    const ws = workspace();
    return ws.orders
      ? ws.orders(shareContactDetails)
      : parseOrderSnapshot(await ws.guests(shareContactDetails), shareContactDetails);
  };

  registerOrderTools(server, { shareContactDetails, refs }, loadOrders);

  registerReceiptTools(server, { shareContactDetails, refs }, loadOrders);

  registerConflictTools(
    server,
    { shareContactDetails, refs },
    async () => {
      const snapshot = await workspace().guests(shareContactDetails);
      return { snapshot, summary: summarizeGuests(snapshot) };
    }
  );

  registerLifecycleTools(
    server,
    { shareContactDetails, refs },
    async () => {
      const snapshot = await workspace().guests(shareContactDetails);
      return { snapshot, summary: summarizeGuests(snapshot) };
    }
  );

  registerReferralTools(
    server,
    { shareContactDetails, refs },
    async () => {
      const snapshot = await workspace().guests(shareContactDetails);
      return { snapshot, summary: summarizeGuests(snapshot) };
    }
  );

  registerCampaignTools(
    server,
    { shareContactDetails, refs },
    async () => {
      const ws = workspace();
      if (!ws.campaigns) {
        throw new Error("Campaign and segment data is not available on this workspace connection.");
      }
      return ws.campaigns(shareContactDetails);
    }
  );

  // Every tool that changes something is registered below this line, so read-only mode leaves it out.
  if (readOnly) return server;

  registerRewardWriteTools(server, (input) => workspace().addRewardDraft(input));

  server.registerTool(
    "lip_draft_program",
    {
      description: "Save a loyalty program as an unpublished draft. It REPLACES THE WHOLE PROGRAM with one earning rule and one reward, so any other rewards, tiers, or policies are dropped. If lip_workspace_status shows more than that, tell the user to edit on the Admin Configure page instead. A person reviews and publishes it in Admin; no tool can publish.",
      inputSchema: z.object({
        ...setupAnswersShape,
        replace_draft: z.boolean().optional()
          .describe("Set only after the user agrees to replace an existing draft")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    async ({ replace_draft: replaceDraft, ...answers }) =>
      textResult(await workspace().draft(answers, replaceDraft ?? false))
  );

  return server;
}
