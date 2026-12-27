export interface McpSettings {
  /** Leaves out every tool that changes something. */
  readOnly: boolean;
  /** Lets one guest's result carry their full name, email address, phone number and birth date. */
  shareContactDetails: boolean;
}

type Environment = Record<string, string | undefined>;

const ON = new Set(["true", "1", "yes", "on"]);
const OFF = new Set(["", "false", "0", "no", "off"]);

function switchFrom(environment: Environment, name: string): boolean {
  const value = (environment[name] ?? "").trim().toLowerCase();
  if (ON.has(value)) return true;
  if (OFF.has(value)) return false;
  // A typo must not quietly turn a safety switch off, or sharing on.
  throw new Error(`${name} must be true or false`);
}

export function mcpSettings(environment: Environment = process.env): McpSettings {
  return {
    readOnly: switchFrom(environment, "LIP_MCP_READ_ONLY"),
    shareContactDetails: switchFrom(environment, "LIP_MCP_SHARE_CONTACT_DETAILS")
  };
}
