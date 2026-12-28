import { randomUUID } from "node:crypto";
import {
  SettingsService,
  aiSettingsSection,
  type AiUsageLedger,
  type AiUsageRecord,
  type SecretBox,
  type SettingsSectionStore,
  type TelemetryService
} from "@loyalty-interchange/server";
import { sendAiRequest } from "../../packages/server/src/ai/http.js";
import type { AiTransport, AiWireRequest } from "../../packages/server/src/ai/types.js";
import type { AiSectionValues } from "../../packages/server/src/settings-ai-values.js";
import type { FakeAi, FakeAiReply, FakeAiRequest } from "./ai-fake-provider.js";
import { MemoryStore, box } from "./settings-fixtures.js";

/** Counts like the stored ledger, in memory. `broken` makes every call fail. */
export class MemoryLedger implements AiUsageLedger {
  public records: AiUsageRecord[] = [];
  public broken = false;

  public async reserve(request: Parameters<AiUsageLedger["reserve"]>[0], cap: Parameters<AiUsageLedger["reserve"]>[1]): Promise<string | undefined> {
    if (this.broken) throw new Error("disk full");
    if (cap && this.records.filter(({ at }) => at >= cap.since).length >= cap.limit) return undefined;
    const id = randomUUID();
    this.records = [...this.records, { id, ...request }];
    return id;
  }

  public async settle(id: string, outcome: Parameters<AiUsageLedger["settle"]>[1]): Promise<void> {
    this.records = outcome === "not_sent"
      ? this.records.filter((record) => record.id !== id)
      : this.records.map((record) => (record.id === id ? { ...record, ...outcome } : record));
  }

  public async entries(): Promise<AiUsageRecord[]> {
    if (this.broken) throw new Error("disk full");
    return this.records;
  }
}

export const NOW = new Date("2026-12-27T18:00:00.000Z");
export const AI_KEY = ["example", "ai", "provider", "key", "0000", "4321"].join("-");
export const NEXT_KEY = ["example", "ai", "provider", "key", "0000", "8765"].join("-");
export const SAMPLE = {
  subject: "We miss you, Sam",
  body: "Hi Sam,\n\nIt has been 41 days since your last visit. You are 1 visit away from your Free Coffee.\n\nExample Bistro"
};

/** A local-model look-alike: a model list, and one scripted answer for everything else. */
export function localReply(answer: () => unknown = () => ({ reply: "OK" }), usage: Record<string, number> | null = { prompt_tokens: 120, completion_tokens: 30 }) {
  return (request: FakeAiRequest): FakeAiReply => {
    if (request.path.endsWith("/models")) return { body: { data: [{ id: "gemma4" }, { id: "house-small" }] } };
    return {
      body: {
        model: "provider-says-this-model",
        choices: [{ message: { role: "assistant", content: JSON.stringify(answer()) }, finish_reason: "stop" }],
        ...(usage ? { usage } : {})
      }
    };
  };
}

export interface AiHarness {
  settings: SettingsService;
  store: MemoryStore;
  ledger: MemoryLedger;
  ai: SettingsSectionStore<AiSectionValues>;
  /** Runs just before each request leaves, so a test can change settings mid-flight. */
  beforeSend: { run?: ((request: AiWireRequest) => Promise<void>) | undefined };
  save(values: Record<string, unknown>, secrets?: Record<string, string | null>): Promise<Record<string, unknown>>;
  run(action: string, input?: Record<string, unknown>): Promise<unknown>;
  view(): Promise<{ values: Record<string, unknown>; info: Record<string, unknown>; status: { tone: string; main: string; quiet?: string; problem?: { message: string; fix: string } }; secrets: Record<string, unknown> }>;
}

export async function aiHarness(options: { allowPrivate?: boolean; transport?: AiTransport; store?: MemoryStore; secrets?: SecretBox } = {}): Promise<AiHarness> {
  const store = options.store ?? new MemoryStore();
  const ledger = new MemoryLedger();
  const beforeSend: AiHarness["beforeSend"] = {};
  const transport: AiTransport = options.transport ?? {
    send: async (request) => {
      await beforeSend.run?.(request);
      return sendAiRequest(request);
    }
  };
  const section = aiSettingsSection({
    storage: { driver: "memory", persistent: false },
    telemetry: {} as TelemetryService,
    aiUsage: ledger,
    allowPrivateAiAddresses: options.allowPrivate !== false
  }, { transport, now: () => NOW });
  const settings = await SettingsService.create({ store, secrets: options.secrets ?? box(), sections: [section!], now: () => NOW });
  return {
    settings,
    store,
    ledger,
    ai: settings.section<AiSectionValues>("ai"),
    beforeSend,
    // A key save says which provider and address it is for. Tests that are not about that say what is saved.
    save: async (values, secrets) => {
      const stored = await settings.section<AiSectionValues>("ai").values();
      const seen = { provider: stored.provider, address: stored.provider === (values["provider"] ?? stored.provider) ? stored.address ?? "" : "", ...values };
      const claimed = typeof secrets?.["api_key"] === "string" && !Object.hasOwn(values, "key_for")
        ? { ...values, key_for: { provider: seen.provider, address: seen.address } }
        : values;
      return (await settings.update("ai", { ...(Object.keys(claimed).length > 0 ? { values: claimed } : {}), ...(secrets ? { secrets } : {}) })).section.values;
    },
    run: async (action, input) => (await settings.run("ai", action, input, "owner")).result,
    view: async () => (await settings.view()).sections["ai"] as never
  };
}

/** A harness already pointed at a fake local model, with a model chosen. */
export async function withLocalModel(fake: FakeAi, options: Parameters<typeof aiHarness>[0] = {}): Promise<AiHarness> {
  const harness = await aiHarness(options);
  await harness.save({ provider: "local", address: fake.url, model: "gemma4" });
  return harness;
}
