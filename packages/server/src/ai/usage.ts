import { AiError, type AiErrorKind } from "./errors.js";
import type { AiAnswer, AiProvider, AiProviderKind, AiTokenCount } from "./types.js";

/** Everything AI is used for, in the order the Usage page lists it. */
export const AI_TASKS = ["guest_draft", "daily_note", "connection_test"] as const;
export type AiTask = (typeof AI_TASKS)[number];

/** What is known when a request is about to be sent. */
export interface AiUsageRequest {
  /** When the request started, as an ISO timestamp. */
  at: string;
  task: AiTask;
  provider: AiProviderKind;
  /** The model the owner chose, never a name a provider sent back. */
  model: string;
}

/** What is known once it has answered or failed. */
export interface AiUsageOutcome {
  /** "not_reported" when the provider did not say. Never zero as a stand-in. */
  inputTokens: AiTokenCount;
  outputTokens: AiTokenCount;
  durationMs: number;
  ok: boolean;
}

/**
 * One request to a provider. These are the only fields: there is nowhere to put a prompt,
 * a draft, a guest's name or anything else about a guest, so erasing a guest has nothing
 * to remove here.
 */
export type AiUsageEntry = AiUsageRequest & AiUsageOutcome;

/** The owner's monthly limit: at most `limit` requests at or after `since`. */
export interface AiUsageCap {
  since: string;
  limit: number;
}

/**
 * Phase 2 implements this over storage. One reservation is made for every request sent to
 * a provider: first attempts, second attempts and connection tests alike.
 */
export interface AiUsageSink {
  /**
   * In one atomic step (one transaction or one statement): count every reservation at or
   * after `cap.since`, settled or not, and add this one only if the count is below
   * `cap.limit`. Returns an id for the reservation, or undefined at the limit. With no cap
   * it always adds. Counting first and adding afterwards would let requests made at the same
   * moment all pass.
   */
  reserve(request: AiUsageRequest, cap: AiUsageCap | undefined): Promise<string | undefined>;
  /**
   * Completes a reservation with its outcome, or removes it for "not_sent". It is not waited
   * for. A reservation that is never settled still counts as one request, and is passed to
   * summarizeAiUsage without an outcome.
   */
  settle(reservation: string, outcome: AiUsageOutcome | "not_sent"): Promise<void>;
}

/** Failures that happen before a request exists, so the reservation is given back. */
const NEVER_SENT: ReadonlySet<AiErrorKind> = new Set(["no_model", "no_key", "no_address", "address_not_allowed", "local_off"]);

/** The first instant of the calendar month, in UTC. */
export function aiMonthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

export interface AiUsageRecording {
  task: AiTask;
  sink: AiUsageSink;
  now: () => Date;
  /** Requests allowed per calendar month. Absent means no limit. */
  monthlyLimit?: number | undefined;
  /** Told, with no detail, when an outcome could not be written down. The request still counted. */
  onSettleFailed?: (() => void) | undefined;
}

/**
 * The same provider, with every request reserved against the monthly limit before it is sent
 * and settled afterwards. Nothing is sent when the reservation fails. A failure to settle
 * changes nothing for the caller: the answer, or the provider's own failure, still comes back.
 */
export function recordAiUsage(provider: AiProvider, { task, sink, now, monthlyLimit, onSettleFailed }: AiUsageRecording): AiProvider {
  const limited = monthlyLimit !== undefined && Number.isFinite(monthlyLimit) && monthlyLimit >= 0;
  const settleFailed = (): void => {
    try {
      onSettleFailed?.();
    } catch {
      // Whoever listens failed too. The draft matters more than either.
    }
  };
  /** Never waited for and never allowed to throw: the answer goes back whatever the store does. */
  const settle = (reservation: string, outcome: AiUsageOutcome | "not_sent"): void => {
    try {
      sink.settle(reservation, outcome).catch(settleFailed);
    } catch {
      settleFailed();
    }
  };
  return {
    kind: provider.kind,
    model: provider.model,
    host: provider.host,
    timeoutMs: provider.timeoutMs,
    listModels: (options) => provider.listModels(options),
    async generate(request) {
      if (request.signal?.aborted === true) throw new AiError("cancelled");
      const started = now();
      const cap = limited ? { since: aiMonthStart(started), limit: Math.floor(monthlyLimit) } : undefined;
      const asked = { at: started.toISOString(), task, provider: provider.kind, model: provider.model ?? "unknown" };
      const reservation = await sink.reserve(asked, cap).catch(() => {
        throw new AiError("usage_unavailable");
      });
      if (reservation === undefined) throw new AiError("monthly_limit");
      const outcome = (inputTokens: AiTokenCount, outputTokens: AiTokenCount, ok: boolean): AiUsageOutcome => ({
        inputTokens,
        outputTokens,
        durationMs: Math.max(0, now().getTime() - started.getTime()),
        ok
      });
      let answer: AiAnswer;
      try {
        answer = await provider.generate(request);
      } catch (error) {
        settle(reservation, error instanceof AiError && NEVER_SENT.has(error.kind) ? "not_sent" : outcome("not_reported", "not_reported", false));
        throw error;
      }
      settle(reservation, outcome(answer.inputTokens, answer.outputTokens, true));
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
  /** Requests that were reserved and never settled: counted, with nothing known about how they went. */
  unsettled: number;
  /** The total the provider reported, or "not_reported" when it reported none. Never zero as a stand-in. */
  inputTokens: AiTokenCount;
  outputTokens: AiTokenCount;
  /** Requests whose token counts are missing from the totals. */
  unreportedRequests: number;
}

const addTokens = (total: AiTokenCount, more: AiTokenCount): AiTokenCount => (more === "not_reported" ? total : total === "not_reported" ? more : total + more);

/** AI use by task and month, newest month first. It is built from usage records only, so it holds no content. */
export function summarizeAiUsage(entries: ReadonlyArray<AiUsageRequest & Partial<AiUsageOutcome>>): AiUsageSummaryRow[] {
  const rows = new Map<string, AiUsageSummaryRow>();
  for (const { at, task, ok, inputTokens = "not_reported", outputTokens = "not_reported" } of entries) {
    const period = at.slice(0, 7);
    const row = rows.get(`${period}|${task}`) ?? { period, task, requests: 0, failed: 0, unsettled: 0, inputTokens: "not_reported", outputTokens: "not_reported", unreportedRequests: 0 };
    rows.set(`${period}|${task}`, {
      ...row,
      requests: row.requests + 1,
      failed: row.failed + (ok === false ? 1 : 0),
      unsettled: row.unsettled + (ok === undefined ? 1 : 0),
      inputTokens: addTokens(row.inputTokens, inputTokens),
      outputTokens: addTokens(row.outputTokens, outputTokens),
      unreportedRequests: row.unreportedRequests + (inputTokens === "not_reported" || outputTokens === "not_reported" ? 1 : 0)
    });
  }
  return [...rows.values()].sort((a, b) => b.period.localeCompare(a.period) || AI_TASKS.indexOf(a.task) - AI_TASKS.indexOf(b.task));
}
