import { z } from "zod";
import { parseCampaignSnapshot, type CampaignSnapshot } from "./campaign-tools.js";
import type { GuestSnapshot } from "./guest-rules.js";
import { parseGuestSnapshot } from "./guest-snapshot.js";
import {
  buildRewardDefinition,
  formatAddedRewardResult,
  formatRewardCatalog,
  resolveRewardDraftTarget,
  type AddRewardDraftInput,
  type RewardDraftInfo
} from "./reward-tools.js";
import { parseOrderSnapshot, type OrderSnapshot } from "./order-tools.js";

const LOCAL_DEVELOPMENT_KEY = "lip-dev-key";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const setupAnswersShape = {
  restaurant_name: z.string().describe("Restaurant name guests will recognize"),
  currency: z.string().describe("Three-letter currency code, for example USD"),
  model: z.enum(["points", "stamps"]).describe("stamps = one per order; points = based on spend"),
  points_per_currency_unit: z.number().int().optional()
    .describe("Points per whole currency unit. Required for points"),
  reward_threshold: z.number().int().describe("Stamps or points needed for the first reward"),
  reward: z.object({
    name: z.string().describe("For example: Free coffee"),
    type: z.enum(["amount_off", "free_item"]),
    value_minor_units: z.number().int()
      .describe("Discount, or maximum free item value, in the smallest unit (600 = $6.00)")
  }),
  typical_order_minor_units: z.number().int()
    .describe("Typical order total in the smallest unit, used only to simulate the program")
};
export type SetupAnswers = z.infer<z.ZodObject<typeof setupAnswersShape>>;

export interface WorkspaceConnection {
  baseUrl: string;
  apiKey: string;
}

export function workspaceConnection(
  environment: Record<string, string | undefined> = process.env
): WorkspaceConnection {
  const url = new URL(environment["LIP_BASE_URL"] ?? "http://127.0.0.1:3210");
  // The address is shown in results, and requests cannot use a password in it.
  if (url.username || url.password) throw new Error("LIP_BASE_URL must not hold a user name or password. Put the key in LIP_API_KEY");
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (!loopback && url.protocol !== "https:") {
    throw new Error("LIP_BASE_URL must use https unless it points to this computer");
  }
  const apiKey = environment["LIP_API_KEY"] ?? (loopback ? LOCAL_DEVELOPMENT_KEY : undefined);
  if (!apiKey) throw new Error("Set LIP_API_KEY to connect to a remote OpenRegulars workspace");
  return { baseUrl: url.href.replace(/\/$/, ""), apiKey };
}

interface Snapshot {
  generated_at?: string;
  program: { name: string };
  summary: { active_members: number };
  workspace?: { state: string; needs_setup: boolean };
  program_management?: { active_program?: unknown; draft?: RewardDraftInfo & { updated_at: string } };
}
interface Preview {
  program: unknown;
  simulation: {
    orders_to_reward: number;
    steps: Array<{ title: string; detail: string }>;
  };
}

class WorkspaceRequestError extends Error {
  public constructor(message: string, public readonly status: number) {
    super(message);
  }
}

export class WorkspaceClient {
  public constructor(
    private readonly connection: WorkspaceConnection,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  public async status(): Promise<string> {
    const snapshot = await this.snapshot();
    return [
      `Workspace: ${this.adminUrl()}`,
      `Live program: ${snapshot.program.name}`,
      `Guests: ${snapshot.summary.active_members}${snapshot.workspace?.state === "sample" ? " (built-in samples)" : ""}`,
      snapshot.program_management?.draft
        ? `Unpublished draft: version ${snapshot.program_management.draft.version}. A person can review it in Admin.`
        : "Unpublished draft: none",
      `Live rules: ${JSON.stringify(snapshot.program_management?.active_program ?? "unavailable")}`,
      ...(snapshot.workspace?.needs_setup
        ? ["Setup is not finished. Ask for the restaurant's answers, then use lip_preview_program."]
        : [])
    ].join("\n");
  }

  /** Guests as Admin sees them, cut down to what the guest tools read. Nothing is kept between calls. */
  public async guests(keepContactDetails: boolean): Promise<GuestSnapshot> {
    return parseGuestSnapshot(await this.request("GET", "snapshot"), keepContactDetails);
  }

  /** Order ledger, reservations, balances, and earning/reward rules for read-only debugging. */
  public async orders(keepContactDetails: boolean): Promise<OrderSnapshot> {
    return parseOrderSnapshot(await this.request("GET", "snapshot"), keepContactDetails);
  }

  /** Campaigns, segments, and aggregate run counts for read-only inspection. */
  public async campaigns(keepContactDetails: boolean): Promise<CampaignSnapshot> {
    return parseCampaignSnapshot(await this.request("GET", "snapshot"), keepContactDetails);
  }

  public async preview(answers: SetupAnswers): Promise<string> {
    return this.describe(await this.requestPreview(answers));
  }

  public async draft(answers: SetupAnswers, replaceDraft: boolean): Promise<string> {
    const existing = (await this.snapshot()).program_management?.draft;
    if (existing && !replaceDraft) {
      return `Not saved. Draft version ${existing.version} already exists. Ask the user before replacing it, then retry with replace_draft: true.`;
    }
    const preview = await this.requestPreview(answers);
    try {
      await this.request("PUT", "program/draft", {
        program: preview.program,
        expected_draft_version: existing?.version ?? 0
      });
    } catch (error) {
      if (!(error instanceof WorkspaceRequestError) || error.status !== 409) throw error;
      return "Not saved. Someone else changed the draft while this one was being prepared. Check lip_workspace_status, then ask the user which draft to keep.";
    }
    return [
      "Draft saved. It is NOT live, and this tool cannot publish it.",
      this.describe(preview),
      `Ask the user to review and publish it in Admin: ${this.adminUrl()}`
    ].join("\n\n");
  }

  public async listRewards(): Promise<string> {
    return formatRewardCatalog(await this.snapshot(), this.adminUrl());
  }

  public async addRewardDraft(input: AddRewardDraftInput): Promise<string> {
    const target = resolveRewardDraftTarget(await this.snapshot());
    const built = buildRewardDefinition(input, target);
    if (!built.ok) return built.message;
    let saved: { draft?: RewardDraftInfo };
    try {
      saved = await this.request<{ draft?: RewardDraftInfo }>("PUT", "program/rewards", {
        reward: built.reward,
        expected_draft_version: target.expectedDraftVersion,
        create_only: true
      });
    } catch (error) {
      if (!(error instanceof WorkspaceRequestError) || error.status !== 409) throw error;
      if (error.message.includes("already exists")) {
        return `Not saved. ${error.message}. Check lip_list_rewards and choose a different reward_id to add a new reward without overwriting it.`;
      }
      return "Not saved. Someone else changed the draft while this reward was being prepared. Check lip_list_rewards, then try again.";
    }
    return formatAddedRewardResult(built.reward, saved, target, this.adminUrl());
  }

  private describe({ simulation }: Preview): string {
    return [
      `Simulated with the real engine; nothing was stored. Orders to first reward: ${simulation.orders_to_reward}`,
      ...simulation.steps.map((step) => `- ${step.title}: ${step.detail}`)
    ].join("\n");
  }

  private adminUrl(): string {
    return `${this.connection.baseUrl}/admin/`;
  }

  private snapshot(): Promise<Snapshot> {
    return this.request("GET", "snapshot");
  }

  private requestPreview(answers: SetupAnswers): Promise<Preview> {
    return this.request("POST", "setup/preview", { answers });
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.connection.baseUrl}/admin/api/v1/${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: `Bearer ${this.connection.apiKey}`,
          ...(body ? { "content-type": "application/json" } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
    } catch {
      throw new Error(`No OpenRegulars workspace answered at ${this.connection.baseUrl}. Start one with npm start`);
    }
    if (!response.ok) {
      const problem = await response.json().catch(() => undefined) as { detail?: string; title?: string; code?: string } | undefined;
      throw new WorkspaceRequestError(
        refusal(response.status, method, problem?.code) ??
          problem?.detail ?? problem?.title ?? `OpenRegulars returned HTTP ${response.status}`,
        response.status
      );
    }
    return await response.json() as T;
  }
}

/** Why the server turned a key away, in words an owner can act on. */
function refusal(status: number, method: string, code: string | undefined): string | undefined {
  if (status === 401) {
    return "OpenRegulars did not accept this key. Check LIP_API_KEY, or make a new key in Admin with the viewer or operator role.";
  }
  if (status !== 403) return undefined;
  if (method === "GET" || code === "location_scoped_forbidden") {
    return "This tool needs a key that covers every location. This key is limited to some locations.";
  }
  return "This key is not allowed to preview or save a draft. Use a key with the operator role that covers every location, or keep to the tools that only read.";
}
