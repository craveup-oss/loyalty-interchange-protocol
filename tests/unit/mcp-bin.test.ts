import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";

const server = fileURLToPath(new URL("../../packages/mcp/src/server.ts", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "lip-mcp-bin-"));

afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("lip-mcp command", () => {
  // npm and npx start the server through a symlink in node_modules/.bin.
  it("serves tools when started through a symlink", async () => {
    const bin = join(folder, "lip-mcp.ts");
    symlinkSync(server, bin);
    const client = new Client({ name: "bin-test", version: "1.0.0" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", bin]
      }));
      expect((await client.listTools()).tools).toHaveLength(24);
    } finally {
      await client.close();
    }
  }, 20_000);
});
