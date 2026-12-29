export const DEFAULT_LOCAL_API_KEY = "lip-dev-key";

export type ApiKeySource = "--api-key" | "LIP_API_KEY";

interface ServerReadyDetails {
  adminUrl: string;
  apiBaseUrl: string;
  apiKey: string;
  apiKeySource?: ApiKeySource;
  databasePath: string;
  discoveryUrl: string;
  doctorCommand?: string;
  testCommand?: string;
  profile?: string;
}

interface FormatOptions {
  color?: boolean;
}

const ansi = {
  reset: "\u001B[0m",
  bold: "\u001B[1m",
  dim: "\u001B[2m",
  cyan: "\u001B[36m",
  green: "\u001B[32m",
  yellow: "\u001B[33m"
};

function shouldUseColor(): boolean {
  return Boolean(
    process.stdout.isTTY &&
    !process.env.NO_COLOR &&
    process.env.TERM !== "dumb"
  );
}

function paint(value: string, code: keyof typeof ansi, enabled: boolean): string {
  return enabled ? `${ansi[code]}${value}${ansi.reset}` : value;
}

function row(label: string, value: string, color: boolean): string {
  return `  ${paint(label.padEnd(10), "dim", color)} ${value}`;
}

/** Only the public local default is ever printed. */
export function isLocalDefaultKey(apiKey: string): boolean {
  return apiKey === DEFAULT_LOCAL_API_KEY;
}

export function formatServerReady(details: ServerReadyDetails, options: FormatOptions = {}): string {
  const color = options.color ?? shouldUseColor();
  const divider = paint("=".repeat(62), "cyan", color);
  const title = `${paint("OpenRegulars", "bold", color)} ${paint("local sandbox", "dim", color)}`;
  const ready = paint("[ready]", "green", color);
  const next = paint("Next steps", "bold", color);
  const isDefaultKey = isLocalDefaultKey(details.apiKey);
  const key = paint(isDefaultKey ? details.apiKey : `set with ${details.apiKeySource ?? "--api-key"} (not shown)`, "yellow", color);
  const doctorCommand = details.doctorCommand ?? "lip doctor";
  const testCommand = details.testCommand ?? "lip test";

  return [
    "",
    divider,
    title,
    `${ready} Reference API and Admin dashboard are running.`,
    "",
    row("Admin", details.adminUrl, color),
    row("API", `${details.apiBaseUrl}/lip/v1`, color),
    row("Health", `${details.apiBaseUrl}/health`, color),
    row("Discovery", details.discoveryUrl, color),
    row("Profile", details.profile ?? "foodservice/1.0", color),
    row("Storage", details.databasePath, color),
    row("Key", key, color),
    "",
    "Use the Admin/API key for both dashboard sign-in and Bearer API requests.",
    ...(isDefaultKey ? [] : ["To run the commands below, first set LIP_API_KEY to that key in your terminal."]),
    "",
    next,
    `  1. Open Admin: ${details.adminUrl}`,
    `  2. Run diagnostics: ${doctorCommand}`,
    `  3. Run baseline conformance: ${testCommand}`,
    "",
    "Bearer example",
    `  curl ${details.apiBaseUrl}/lip/v1/capabilities \\`,
    `    -H "Authorization: Bearer ${isDefaultKey ? details.apiKey : "$LIP_API_KEY"}"`,
    "",
    paint("Press Ctrl+C to stop the local server.", "dim", color),
    divider,
    ""
  ].join("\n");
}
