#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mcpSettings } from "./settings.js";
import { buildLipMcpServer } from "./tools.js";
import { WorkspaceClient, workspaceConnection } from "./workspace.js";

/**
 * The server an AI app starts on the owner's computer: settings come from the
 * environment and the workspace is reached with a key.
 */
export function createLipMcpServer(
  environment: Record<string, string | undefined> = process.env,
  referenceKey?: Uint8Array
): McpServer {
  return buildLipMcpServer({
    ...mcpSettings(environment),
    workspace: () => new WorkspaceClient(workspaceConnection(environment)),
    referenceKey
  });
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
