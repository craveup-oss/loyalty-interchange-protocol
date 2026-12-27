import { AiError, type AiErrorKind } from "./errors.js";
import type { AiAnswer, AiProvider, AiProviderKind, AiTokenCount } from "./types.js";

/** Everything AI is used for, in the order the Usage page lists it. */
export const AI_TASKS = ["guest_draft", "daily_note", "connection_test"] as const;
export type AiTask = (typeof AI_TASKS)[number];

/**
 * One request to a provider. These are the only fields: there is nowhere to put a prompt,
 * a draft, a guest's name or anything else about a guest, so erasing a guest has nothing
 * to remove here. The model is the one the owner chose, never a name a provider sent back,
 * and the token counts are whole numbers or "not_reported".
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
 * drafts, daily notes, second attempts, failed requests and connection tests.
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
      const entry = (inputTokens: AiTokenCount, outputTokens: AiTokenCount, ok: boolean): AiUsageEntry => ({
        at: started.toISOString(),
        task,
        provider: provider.kind,
        model: provider.model ?? "unknown",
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
          await sink.record(entry("not_reported", "not_reported", false));
        }
        throw error;
      }
      await sink.record(entry(answer.inputTokens, answer.outputTokens, true));
      return answer;
    }
  };
}

/** One line of the Usage page: one task in one calendar month (UTC). */
export interface AiUsageSummaryRow {
  /** The month, as "2026-12". */
  period: string;
  task: AiTask;
  requests: number;
  failed: number;
  /** The total the provider reported, or "not_reported" when it reported none. Never zero as a stand-in. */
  inputTokens: AiTokenCount;
  outputTokens: AiTokenCount;
  /** Requests whose token counts are missing from the totals. */
  unreportedRequests: number;
}

const addTokens = (total: AiTokenCount, more: AiTokenCount): AiTokenCount => (more === "not_reported" ? total : total === "not_reported" ? more : total + more);

/** AI use by task and month, newest month first. It is built from usage records only, so it holds no content. */
export function summarizeAiUsage(entries: readonly AiUsageEntry[]): AiUsageSummaryRow[] {
  const rows = new Map<string, AiUsageSummaryRow>();
  for (const { at, task, ok, inputTokens, outputTokens } of entries) {
    const period = at.slice(0, 7);
    const row = rows.get(`${period}|${task}`) ?? { period, task, requests: 0, failed: 0, inputTokens: "not_reported", outputTokens: "not_reported", unreportedRequests: 0 };
    rows.set(`${period}|${task}`, {
      ...row,
      requests: row.requests + 1,
      failed: row.failed + (ok ? 0 : 1),
      inputTokens: addTokens(row.inputTokens, inputTokens),
      outputTokens: addTokens(row.outputTokens, outputTokens),
      unreportedRequests: row.unreportedRequests + (inputTokens === "not_reported" || outputTokens === "not_reported" ? 1 : 0)
    });
  }
  return [...rows.values()].sort((a, b) => b.period.localeCompare(a.period) || AI_TASKS.indexOf(a.task) - AI_TASKS.indexOf(b.task));
}
