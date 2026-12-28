import { readFile } from "node:fs/promises";
import {
  assertPublishedKeyIsLocal,
  createDemoPlatform,
  startReferenceServer,
  type RunningServer
} from "@loyalty-interchange/server";
import type { ProgramDefinition } from "@loyalty-interchange/reference";
import { openBrowser, recordServer } from "./launch.js";
import { formatServerReady, isLocalDefaultKey, type ApiKeySource } from "./presentation.js";

export interface MockOptions {
  host: string;
  port: number;
  apiKey: string;
  /** Named at startup when the key itself is not shown. */
  apiKeySource?: ApiKeySource;
  databasePath?: string;
  reset?: boolean;
  seed?: boolean;
  rateLimit?: {
    maxRequests: number;
    windowMs: number;
  };
  structuredLogs?: boolean;
  /** Path to a JSON program definition that replaces the built-in demo program. */
  programPath?: string;
  /** Start with /lip/v1 writes frozen (maintenance mode). */
  writeFrozen?: boolean;
  /** Development-only opt-in for loopback/private webhook receivers. */
  allowPrivateWebhookNetworks?: boolean;
  /** The address people outside reach this server at (LIP_PUBLIC_URL). */
  publicUrl?: string;
  /** Lets Settings reach an AI provider on the owner's own network. Off unless asked for. */
  allowPrivateAiAddresses?: boolean;
  /** Open Admin in the default browser once the server is ready. */
  open?: boolean;
}

async function loadProgram(path: string): Promise<ProgramDefinition> {
  const raw = await readFile(path, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Program file ${path} must contain a JSON object`);
  }
  return parsed as ProgramDefinition;
}

export async function startMockServer(options: MockOptions): Promise<RunningServer> {
  assertPublishedKeyIsLocal(options.apiKey, options.publicUrl, "LIP_API_KEY");
  const program = options.programPath ? await loadProgram(options.programPath) : undefined;
  const platform = await createDemoPlatform({
    databasePath: options.databasePath ?? ":memory:",
    ...(options.reset ? { reset: true } : {}),
    ...(options.seed === false ? { seed: false } : {}),
    ...(program ? { program } : {}),
    ...(options.allowPrivateWebhookNetworks ? { allowPrivateWebhookNetworks: true } : {}),
    ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
    ...(options.allowPrivateAiAddresses ? { allowPrivateAiAddresses: true } : {})
  });
  const running = await startReferenceServer(platform.engine, {
    host: options.host,
    port: options.port,
    apiKey: options.apiKey,
    reservationTtlSeconds: 120,
    ...(options.rateLimit ? { rateLimit: options.rateLimit } : {}),
    ...(options.writeFrozen ? { writeFrozen: true } : {}),
    ...(options.structuredLogs ? {
      requestLogger: (entry) => console.log(JSON.stringify({ event: "http_request", ...entry }))
    } : {}),
    persistState: (state) => platform.store.save(state),
    admin: {
      ...(platform.adminAssetRoot ? { assetRoot: platform.adminAssetRoot } : {}),
      storage: platform.store.status,
      programs: platform.programs,
      campaigns: platform.campaigns,
      customerData: platform.customerData,
      memberships: platform.memberships,
      access: platform.access,
      engagement: platform.engagement,
      locations: platform.locations,
      settings: platform.settings,
      webhookManager: platform.webhooks
    }
  }).catch(async (error: unknown) => {
    await platform.close();
    throw error;
  });
  return {
    ...running,
    close: async () => {
      await running.close();
      await platform.close();
    }
  };
}

function shellToken(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export async function runMockServer(
  options: MockOptions,
  output: (message: string) => void = console.log
): Promise<void> {
  const running = await startMockServer(options);
  const displayHost = options.host === "0.0.0.0" ? "127.0.0.1" : options.host;
  const port = new URL(running.url).port;
  const apiBaseUrl = `http://${displayHost}:${port}`;
  const commandPrefix = process.env.npm_lifecycle_event ? "npm run lip --" : "lip";
  const connectionArgs = shellToken(apiBaseUrl) + (isLocalDefaultKey(options.apiKey) ? ` --api-key ${options.apiKey}` : "");
  output(formatServerReady({
    adminUrl: `${apiBaseUrl}/admin/`,
    apiBaseUrl,
    apiKey: options.apiKey,
    ...(options.apiKeySource ? { apiKeySource: options.apiKeySource } : {}),
    databasePath: options.databasePath ?? ":memory:",
    discoveryUrl: `${apiBaseUrl}/.well-known/lip`,
    doctorCommand: `${commandPrefix} doctor ${connectionArgs}`,
    testCommand: `${commandPrefix} test ${connectionArgs}`
  }));

  const forgetServer = options.databasePath ? recordServer(options.databasePath, Number(port)) : undefined;
  if (options.open) openBrowser(`${apiBaseUrl}/admin/`);

  await new Promise<void>((resolve) => {
    const close = (): void => {
      forgetServer?.();
      void running.close().then(resolve);
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
  });
}
