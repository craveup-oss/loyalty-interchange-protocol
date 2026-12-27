import type { AiUsageLedger } from "./ai-usage-store.js";
import type { TelemetryService } from "./telemetry.js";

/** What sections may need from the platform that hosts them. Both platforms pass all of it. */
export interface SettingsSectionContext {
  storage: { driver: string; persistent: boolean };
  databaseBytes?: () => Promise<number | undefined>;
  telemetry: TelemetryService;
  /** Whether this server may ask GitHub about new versions. Defaults to LIP_UPDATE_CHECK. */
  updateChecks?: boolean;
  /**
   * Counts AI requests against the owner's monthly limit and keeps the record the Usage
   * page is built from. Shared by every server on the same database.
   */
  aiUsage: AiUsageLedger;
  /**
   * The address people outside reach this server at, such as "https://rewards.example.test",
   * with no path and no trailing slash. Only set when whoever runs the server configured it
   * (LIP_PUBLIC_URL). It is never taken from a request, so a section may trust it.
   */
  publicUrl?: string;
  /**
   * Whether an AI provider may be reached at a private address, such as a model on the
   * owner's own computer. True only where the people using the server also run it; a hosted
   * server must leave it false, or one customer could reach another's network.
   */
  allowPrivateAiAddresses: boolean;
}

export const PUBLIC_URL_ENV = "LIP_PUBLIC_URL";
export const AI_PRIVATE_ADDRESSES_ENV = "LIP_AI_PRIVATE_ADDRESSES";

/** The configured public address of this server, or undefined when none is set. */
export function resolvePublicUrl(env: Record<string, string | undefined>): string | undefined {
  const value = env[PUBLIC_URL_ENV]?.trim();
  if (!value) return undefined;
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  const plain = url && (url.protocol === "https:" || url.protocol === "http:")
    && url.pathname === "/" && !url.search && !url.hash && !value.includes("#") && !url.username && !url.password;
  // The value is left out of the message: it may hold a password.
  if (!url || !plain) {
    throw new Error(`${PUBLIC_URL_ENV} must be the address of this server and nothing after it, such as https://rewards.example.test`);
  }
  return url.origin;
}

/**
 * Whether AI providers at private addresses are allowed. `fallback` is the answer when
 * nothing is set: true for a server people run for themselves, false for anything hosted.
 */
export function resolvePrivateAiAddresses(env: Record<string, string | undefined>, fallback: boolean): boolean {
  const value = env[AI_PRIVATE_ADDRESSES_ENV]?.trim();
  if (!value) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${AI_PRIVATE_ADDRESSES_ENV} must be true or false, not "${value}"`);
}

/**
 * Both switches as a server started from its environment reads them. Spread the result
 * into the platform's options. `privateAiByDefault` is true only for a server on its own
 * SQLite file, which the people using it also run. Hosted products must not call this.
 */
export function settingsOptionsFromEnv(
  env: Record<string, string | undefined>,
  { privateAiByDefault }: { privateAiByDefault: boolean }
): { publicUrl?: string; allowPrivateAiAddresses?: true } {
  const publicUrl = resolvePublicUrl(env);
  return {
    ...(publicUrl !== undefined ? { publicUrl } : {}),
    ...(resolvePrivateAiAddresses(env, privateAiByDefault) ? { allowPrivateAiAddresses: true as const } : {})
  };
}
