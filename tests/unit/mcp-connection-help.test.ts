import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assistantStatus } from "../../packages/mcp/src/assistant-status.js";
import { KEY_PLACEHOLDER, connectionHelp } from "../../packages/mcp/src/connection-help.js";
import { mcpSettings } from "../../packages/mcp/src/settings.js";
import { MCP_VERSION } from "../../packages/mcp/src/version.js";
import { workspaceConnection } from "../../packages/mcp/src/workspace.js";

const SERVER = "https://loyalty.example.test";
const serverIn = (code: string) => (JSON.parse(code) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> }).mcpServers;

describe("connection help for the Settings page", () => {
  it("gives copy-ready setup for Claude Code, Claude Desktop and Cursor", () => {
    const help = connectionHelp({ serverUrl: SERVER });
    expect(help.problem).toBeUndefined();
    expect(help.serverUrl).toBe(SERVER);
    expect(help.snippets.map(({ app, name }) => [app, name])).toEqual([
      ["claude-code", "Claude Code"], ["claude-desktop", "Claude Desktop"], ["cursor", "Cursor"]
    ]);
    for (const { steps, code, keyKeptIn, documentation } of help.snippets) {
      expect(steps.length).toBeGreaterThan(1);
      expect(steps.join(" ")).toContain(KEY_PLACEHOLDER);
      expect(code).toContain(KEY_PLACEHOLDER);
      expect(keyKeptIn).toMatch(/on this computer/);
      expect(new URL(documentation).protocol).toBe("https:");
    }
    expect(help.snippets.map(({ documentation }) => new URL(documentation).hostname))
      .toEqual(["code.claude.com", "modelcontextprotocol.io", "cursor.com"]);
  });

  it("writes one command for Claude Code, with its options before the server name", () => {
    const [claudeCode] = connectionHelp({ serverUrl: SERVER }).snippets;
    expect(claudeCode).toMatchObject({ format: "shell" });
    expect(claudeCode!.code).toBe(
      `claude mcp add --env LIP_BASE_URL=${SERVER} --env LIP_API_KEY=${KEY_PLACEHOLDER} --env LIP_MCP_READ_ONLY=true ` +
      `--transport stdio --scope user openregulars -- npx -y @loyalty-interchange/mcp@${MCP_VERSION}`
    );
  });

  it("keeps a plain address with a port or a name outside English as it is", () => {
    expect(connectionHelp({ serverUrl: "https://café.example.test:8443/loyalty/admin" }).serverUrl).toBe("https://xn--caf-dma.example.test:8443/loyalty");
  });

  it("quotes an address a shell would otherwise read as a pattern", () => {
    const [claudeCode] = connectionHelp({ serverUrl: "http://[::1]:4100/admin/" }).snippets;
    expect(claudeCode!.code).toContain('--env "LIP_BASE_URL=http://[::1]:4100" --env LIP_API_KEY=');
  });

  it("writes the same server entry for Claude Desktop and Cursor, each for its own file", () => {
    const [, desktop, cursor] = connectionHelp({ serverUrl: SERVER }).snippets;
    for (const snippet of [desktop!, cursor!]) {
      expect(snippet.format).toBe("json");
      expect(serverIn(snippet.code)).toEqual({
        openregulars: {
          command: "npx",
          args: ["-y", `@loyalty-interchange/mcp@${MCP_VERSION}`],
          env: { LIP_BASE_URL: SERVER, LIP_API_KEY: KEY_PLACEHOLDER, LIP_MCP_READ_ONLY: "true" }
        }
      });
    }
    expect(desktop!.steps.join(" ")).toContain("claude_desktop_config.json");
    expect(cursor!.steps.join(" ")).toContain("~/.cursor/mcp.json");
  });

  it("produces settings the assistant connection itself accepts", () => {
    const { env } = serverIn(connectionHelp({ serverUrl: `${SERVER}/admin/` }).snippets[1]!.code)["openregulars"]!;
    expect(workspaceConnection(env)).toEqual({ baseUrl: SERVER, apiKey: KEY_PLACEHOLDER });
    expect(mcpSettings(env)).toEqual({ readOnly: true, shareContactDetails: false });
  });

  it("is read-only unless the owner lets the assistant save drafts, and names the key to make", () => {
    const readOnly = connectionHelp({ serverUrl: SERVER });
    expect(readOnly.keyRole).toBe("viewer");
    expect(readOnly.snippets.every(({ code }) => code.includes("LIP_MCP_READ_ONLY"))).toBe(true);

    const drafting = connectionHelp({ serverUrl: SERVER, allowDrafts: true });
    expect(drafting.keyRole).toBe("operator");
    expect(drafting.snippets.some(({ code }) => code.includes("LIP_MCP_READ_ONLY"))).toBe(false);
    expect(drafting.notes.join(" ")).toMatch(/operator key can do more than save drafts/);
    for (const help of [readOnly, drafting]) {
      expect(help.snippets[0]!.steps[0]).toContain(`${help.keyRole} role`);
      expect(help.snippets.every(({ code }) => !code.includes("SHARE_CONTACT_DETAILS"))).toBe(true);
    }
  });

  it("says what leaves the server and where it goes", () => {
    expect(connectionHelp({ serverUrl: SERVER }).notes.join(" ")).toMatch(/first names.*to the AI app.*company that runs it/);
  });

  it("never copies a password, a query or a page path into a snippet", () => {
    const help = connectionHelp({ serverUrl: "https://owner:hunter2@loyalty.example.test/shop/admin/guests?token=abc#top" });
    expect(help.serverUrl).toBe(`${SERVER}/shop`);
    const all = JSON.stringify(help);
    for (const leaked of ["hunter2", "owner:", "token", "#top", "guests"]) expect(all).not.toContain(leaked);
  });

  it("notes that an address on this computer only works on this computer", () => {
    const help = connectionHelp({ serverUrl: "http://127.0.0.1:3210/admin/" });
    expect(help.serverUrl).toBe("http://127.0.0.1:3210");
    expect(help.notes.join(" ")).toMatch(/only works on the computer OpenRegulars runs on/);
    expect(connectionHelp({ serverUrl: SERVER }).notes.join(" ")).not.toMatch(/only works on the computer/);
  });

  it.each([
    ["not an address", /address/],
    ["ftp://loyalty.example.test", /address/],
    ["http://loyalty.example.test", /https/],
    ["https://loyalty.example.test/it's $HOME", /address/],
    ["https://loyalty$(id).example.test", /address/],
    ["https://loyalty`id`.example.test", /address/],
    ["https://a;b.example.test", /address/],
    ["https://a&b.example.test", /address/],
    ["https://a'b.example.test", /address/],
    ["https://a\"b.example.test", /address/]
  ])("explains what is wrong with %j instead of writing a snippet", (serverUrl, problem) => {
    const help = connectionHelp({ serverUrl });
    expect(help.problem).toMatch(problem);
    expect(help.snippets).toEqual([]);
  });

  it("pins the version of this package, or one the caller gives", () => {
    const packageJson = JSON.parse(readFileSync(new URL("../../packages/mcp/package.json", import.meta.url), "utf8")) as { version: string };
    expect(MCP_VERSION).toBe(packageJson.version);
    expect(connectionHelp({ serverUrl: SERVER, version: "1.2.3" }).snippets[0]!.code).toContain("@loyalty-interchange/mcp@1.2.3");
    expect(connectionHelp({ serverUrl: SERVER, version: "latest; rm -rf ~" }).problem).toMatch(/version/);
  });
});

describe("whether an assistant is connected", () => {
  const now = new Date("2026-12-26T18:00:00Z");
  const before = (milliseconds: number) => new Date(now.getTime() - milliseconds).toISOString();
  const MINUTE = 60_000;

  it("says so when there is no key, or it has never been used", () => {
    expect(assistantStatus(undefined, now)).toEqual({ state: "no-key", summary: "No assistant is connected yet." });
    expect(assistantStatus({ active: true }, now).state).toBe("never-used");
  });

  it("tells how long ago the assistant last asked something", () => {
    expect(assistantStatus({ active: true, last_used_at: before(10_000) }, now))
      .toMatchObject({ state: "working", summary: expect.stringContaining("just now") });
    expect(assistantStatus({ active: true, last_used_at: before(MINUTE) }, now).summary).toContain("1 minute ago");
    expect(assistantStatus({ active: true, last_used_at: before(5 * MINUTE) }, now).summary).toContain("5 minutes ago");
    expect(assistantStatus({ active: true, last_used_at: before(3 * 60 * MINUTE) }, now))
      .toMatchObject({ state: "working", lastUsedAt: before(3 * 60 * MINUTE), summary: expect.stringContaining("3 hours ago") });
    // A clock a little ahead on the server is not a reason to show nonsense.
    expect(assistantStatus({ active: true, last_used_at: before(-5_000) }, now).summary).toContain("just now");
  });

  it("says when the key has not been used for more than a day", () => {
    const status = assistantStatus({ active: true, last_used_at: before(6 * 24 * 60 * MINUTE) }, now);
    expect(status.state).toBe("not-lately");
    expect(status.summary).toMatch(/Not used lately.*Dec 20, 2026/);
  });

  it("says when the key was switched off or ran out", () => {
    expect(assistantStatus({ active: false, revoked_at: before(24 * 60 * MINUTE), last_used_at: before(MINUTE) }, now))
      .toMatchObject({ state: "switched-off", summary: expect.stringContaining("Dec 25, 2026") });
    expect(assistantStatus({ active: false }, now).state).toBe("switched-off");
    expect(assistantStatus({ active: true, expires_at: before(MINUTE), last_used_at: before(2 * MINUTE) }, now).state).toBe("expired");
    expect(assistantStatus({ active: true, expires_at: before(-MINUTE), last_used_at: before(MINUTE) }, now).state).toBe("working");
  });
});
