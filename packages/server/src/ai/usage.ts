import { AiError, type AiErrorKind } from "./errors.js";
import type { AiAnswer, AiProvider, AiProviderKind, AiTokenCount } from "./types.js";

export type AiTask = "guest_draft" | "connection_test";

/**
 * One request to a provider. These are the only fields: there is nowhere to put a prompt,
 * a draft, a guest's name or anything else about a guest, so erasing a guest has nothing
 * to remove here.
 */
export interface AiUsageEntry {
  /** When the request started, as an ISO timestamp. */
  at: string;
  task: AiTask;
  provider: AiProviderKind;
  model: string;
  /** "not_reported" when the provider did not say. Never zero as a stand-in. */
  inputTokens: AiTokenCount;
  outputTokens: AiTokenCount;
  durationMs: number;
  ok: boolean;
}

/** Phase 2 implements this over storage. */
export interface AiUsageSink {
  record(entry: AiUsageEntry): Promise<void>;
  /** How many requests were recorded at or after the given ISO timestamp. */
  countSince(since: string): Promise<number>;
}

/** Failures that happen before a request exists, so there is nothing to record. */
const NEVER_SENT: ReadonlySet<AiErrorKind> = new Set(["no_model", "no_key", "no_address", "address_not_allowed", "local_off"]);

/** The first instant of the calendar month, in UTC. */
export function aiMonthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/**
 * Stops before a request when the month's limit is used up. Every recorded request counts:
 * drafts, second attempts, failed requests and connection tests.
 */
export async function assertAiMonthlyLimit(sink: AiUsageSink, limit: number | undefined, now: Date): Promise<void> {
  if (limit === undefined || !Number.isFinite(limit) || limit < 0) return;
  if ((await sink.countSince(aiMonthStart(now))) >= Math.floor(limit)) throw new AiError("monthly_limit");
}

export interface AiUsageRecording {
  task: AiTask;
  sink: AiUsageSink;
  now: () => Date;
}

/** The same provider, with every request it makes written to the usage sink. */
export function recordAiUsage(provider: AiProvider, { task, sink, now }: AiUsageRecording): AiProvider {
  return {
    kind: provider.kind,
    model: provider.model,
    host: provider.host,
    timeoutMs: provider.timeoutMs,
    listModels: (options) => provider.listModels(options),
    async generate(request) {
      const started = now();
      const entry = (model: string, inputTokens: AiTokenCount, outputTokens: AiTokenCount, ok: boolean): AiUsageEntry => ({
        at: started.toISOString(),
        task,
        provider: provider.kind,
        model,
        inputTokens,
        outputTokens,
        durationMs: Math.max(0, now().getTime() - started.getTime()),
        ok
      });
      let answer: AiAnswer;
      try {
        answer = await provider.generate(request);
      } catch (error) {
        if (!(error instanceof AiError && NEVER_SENT.has(error.kind))) {
          await sink.record(entry(provider.model ?? "unknown", "not_reported", "not_reported", false));
        }
        throw error;
      }
      await sink.record(entry(answer.model, answer.inputTokens, answer.outputTokens, true));
      return answer;
    }
  };
}
