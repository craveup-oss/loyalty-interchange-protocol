/**
 * Setup text for connecting an owner's AI app, for the Admin Settings page.
 * No Node imports, so the browser can use this file. It never puts a real key
 * in a snippet: the owner pastes theirs over the placeholder.
 *
 * Formats checked against each app's own documentation on 2026-12-26:
 * - Claude Code, `claude mcp add`: https://code.claude.com/docs/en/mcp
 * - Claude Desktop, claude_desktop_config.json: https://modelcontextprotocol.io/docs/develop/connect-local-servers
 * - Cursor, ~/.cursor/mcp.json: https://cursor.com/docs/context/mcp, which that day
 *   forwarded to https://docs.grok.com/build/agents-window/mcp. That page names the
 *   app Grok Build and gives the same file and format.
 */
import { MCP_VERSION } from "./version.js";

export const KEY_PLACEHOLDER = "PASTE-YOUR-KEY-HERE";

const SERVER_NAME = "openregulars";
const PACKAGE = "@loyalty-interchange/mcp";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
// Anything else in a host or path could change the meaning of a pasted shell command.
const PLAIN_HOST = /^([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:\d+)?$/;
const PLAIN_PATH = /^[A-Za-z0-9._~/-]*$/;
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

// An address like http://[::1]:3210 is a pattern to some shells unless quoted.
// The address check leaves nothing in a value that could end the quotes.
const shellWord = (word: string) => /^[A-Za-z0-9._~:/=@-]+$/.test(word) ? word : `"${word}"`;

export interface ConnectionSnippet {
  app: "claude-code" | "claude-desktop" | "cursor";
  name: string;
  /** What to do, in order, in plain words. */
  steps: string[];
  format: "shell" | "json";
  /** Ready to copy. Holds the placeholder, never a key. */
  code: string;
  /** Where the key ends up once the owner pastes it. */
  keyKeptIn: string;
  /** The app's own page on this setup. */
  documentation: string;
}

export interface ConnectionHelp {
  /** Set when no snippet can be written, in words the owner can act on. */
  problem?: string;
  /** The address the snippets use, without any password, query or page path. */
  serverUrl?: string;
  /** The role to give the assistant's key in Admin. */
  keyRole: "viewer" | "operator";
  /** Things the owner should know before connecting, including what leaves the server. */
  notes: string[];
  snippets: ConnectionSnippet[];
}

export interface ConnectionHelpInput {
  /** Where OpenRegulars is reached, for example the address Admin is open at. */
  serverUrl: string;
  /** Let the assistant save an unpublished draft of the program. Off unless set. */
  allowDrafts?: boolean;
  /** The version of the assistant connection to pin. This package's own unless set. */
  version?: string;
}

function baseUrlOf(serverUrl: string): { baseUrl: string; loopback: boolean } | { problem: string } {
  const unusable = { problem: "That does not look like a web address OpenRegulars can be reached at. It should look like https://loyalty.example.com" };
  let url: URL;
  try {
    url = new URL(serverUrl);
  } catch {
    return unusable;
  }
  if (!["http:", "https:"].includes(url.protocol)) return unusable;
  // Admin pages live under /admin; the server itself is whatever comes before.
  const path = url.pathname.replace(/\/admin(\/.*)?$/, "").replace(/\/+$/, "");
  if (!PLAIN_HOST.test(url.host) || !PLAIN_PATH.test(path)) return unusable;
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (!loopback && url.protocol !== "https:") {
    return { problem: "An assistant can only connect over https, unless OpenRegulars runs on the same computer. Put OpenRegulars behind an https address first." };
  }
  return { baseUrl: `${url.protocol}//${url.host}${path}`, loopback };
}

export function connectionHelp({ serverUrl, allowDrafts = false, version = MCP_VERSION }: ConnectionHelpInput): ConnectionHelp {
  const keyRole = allowDrafts ? "operator" : "viewer";
  const base = baseUrlOf(serverUrl);
  if ("problem" in base) return { problem: base.problem, keyRole, notes: [], snippets: [] };
  if (!VERSION.test(version)) return { problem: "That is not a version number, such as 1.2.3.", keyRole, notes: [], snippets: [] };

  const env: Record<string, string> = {
    LIP_BASE_URL: base.baseUrl,
    LIP_API_KEY: KEY_PLACEHOLDER,
    ...(allowDrafts ? {} : { LIP_MCP_READ_ONLY: "true" })
  };
  const args = ["-y", `${PACKAGE}@${version}`];
  const file = JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "npx", args, env } } }, null, 2);
  const makeKey = `In Admin, make a key for the assistant with the ${keyRole} role, and copy it.`;
  const paste = `with your key in place of ${KEY_PLACEHOLDER}`;
  const merge = `If the file already has "mcpServers", add only the "${SERVER_NAME}" part inside it.`;

  return {
    serverUrl: base.baseUrl,
    keyRole,
    notes: [
      "The connection runs on your computer. It reads guest records from OpenRegulars and passes first names, visit facts, reward progress and marketing answers to the AI app, and so to the company that runs it. Email addresses, phone numbers and birth dates are not passed on.",
      allowDrafts
        ? "The assistant can save a draft of your program. Only you can publish it, in Admin. An operator key can do more than save drafts if someone else gets hold of it, so keep it private."
        : "The assistant can look but cannot change anything.",
      "The computer that runs the AI app needs Node.js 22 or newer.",
      ...(base.loopback ? ["This address only works on the computer OpenRegulars runs on."] : [])
    ],
    snippets: [
      {
        app: "claude-code",
        name: "Claude Code",
        steps: [
          makeKey,
          `Open a terminal and run this command, ${paste}.`,
          `Start Claude Code and type /mcp to check that ${SERVER_NAME} is connected.`
        ],
        format: "shell",
        // Claude Code reads a server name placed right after --env as one more variable, so --transport comes between.
        code: `claude mcp add ${Object.entries(env).map(([name, value]) => `--env ${shellWord(`${name}=${value}`)}`).join(" ")} --transport stdio --scope user ${SERVER_NAME} -- npx ${args.join(" ")}`,
        keyKeptIn: "Claude Code keeps the key in the file .claude.json in your home folder on this computer.",
        documentation: "https://code.claude.com/docs/en/mcp"
      },
      {
        app: "claude-desktop",
        name: "Claude Desktop",
        steps: [
          makeKey,
          "In Claude Desktop, open Settings from the Claude menu, choose Developer, then Edit Config. This opens the file claude_desktop_config.json.",
          `Add this to the file, ${paste}. ${merge}`,
          "Save the file, quit Claude Desktop completely, and open it again."
        ],
        format: "json",
        code: file,
        keyKeptIn: "The key is kept as plain text in claude_desktop_config.json on this computer.",
        documentation: "https://modelcontextprotocol.io/docs/develop/connect-local-servers"
      },
      {
        app: "cursor",
        name: "Cursor",
        steps: [
          makeKey,
          "Open the file ~/.cursor/mcp.json in your home folder. Create it if it is not there.",
          `Add this to the file, ${paste}. ${merge}`,
          `Save the file. Cursor reads it for every project you open. If ${SERVER_NAME} does not show up, restart Cursor.`
        ],
        format: "json",
        code: file,
        keyKeptIn: "The key is kept as plain text in ~/.cursor/mcp.json on this computer. Do not put it in a project's own .cursor/mcp.json, which can end up shared with other people.",
        documentation: "https://cursor.com/docs/context/mcp"
      }
    ]
  };
}
