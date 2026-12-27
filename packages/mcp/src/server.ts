#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { schemaRegistry } from "@loyalty-interchange/protocol";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { summarizeGuests } from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, guestRefs } from "./guest-text.js";
import { registerGuestTools } from "./guest-tools.js";
import { mcpSettings } from "./settings.js";
import { MCP_VERSION } from "./version.js";
import { WorkspaceClient, setupAnswersShape, workspaceConnection } from "./workspace.js";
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

/**
 * `referenceKey` keys the references results use for guests. Leave it out:
 * each server then makes its own, which lasts until the server stops.
 */
export function createLipMcpServer(
  environment: Record<string, string | undefined> = process.env,
  referenceKey?: Uint8Array
): McpServer {
  const settings = mcpSettings(environment);
  const workspace = () => new WorkspaceClient(workspaceConnection(environment));
  const server = new McpServer(
    { name: "lip", version: MCP_VERSION },
    {
      instructions: [
        "OpenRegulars MCP server.",
        settings.readOnly
          ? "This connection is read-only. To look at a restaurant's program, call lip_workspace_status. lip_preview_program tries out a program without saving it, and needs a key with the operator role. Changes are made by a person in Admin."
          : "To set up or change a restaurant's program, call lip_workspace_status, then lip_preview_program, then lip_draft_program. Publishing is always done by a person in Admin.",
        "For questions about guests, call lip_guests_worth_a_look, lip_guest and lip_week_summary. They only read. No tool sends a message or changes a guest's points or rewards; the owner does that in Admin. Marketing may go only to guests whose marketing answer is yes.",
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

  registerGuestTools(
    server,
    { shareContactDetails: settings.shareContactDetails, refs: guestRefs(referenceKey) },
    async () => summarizeGuests(await workspace().guests(settings.shareContactDetails))
  );

  // Every tool that changes something is registered below this line, so read-only mode leaves it out.
  if (settings.readOnly) return server;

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

async function main(): Promise<void> {
  const server = createLipMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isMain =
  process.argv[1] !== undefined &&
  existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

export { REPO_ROOT } from "./lib.js";
