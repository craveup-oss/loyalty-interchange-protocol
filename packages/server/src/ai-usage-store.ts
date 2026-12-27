import { randomUUID } from "node:crypto";
import type { AsyncStateStore } from "@loyalty-interchange/storage";
import type { AiUsageCap, AiUsageOutcome, AiUsageRequest, AiUsageSink } from "./ai/usage.js";

/** One request to an AI provider: counts and times only, never content or anything about a guest. */
export type AiUsageRecord = AiUsageRequest & Partial<AiUsageOutcome> & { id: string };

export interface AiUsageState {
  version: 1;
  entries: AiUsageRecord[];
}

/** The monthly count sections reserve against, and the record the Usage page is built from. */
export interface AiUsageLedger extends AiUsageSink {
  /** Every request kept, oldest first. Pass it to summarizeAiUsage. */
  entries(): Promise<AiUsageRecord[]>;
}

/** Calendar months kept besides the current one. */
const MONTHS_KEPT = 12;
/** Tries against other servers writing at the same moment before giving up. */
const ATTEMPTS = 8;

function keptSince(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - MONTHS_KEPT, 1)).toISOString();
}

/**
 * AI usage in one stored record. Every change is made on the latest stored copy and saved
 * only if nothing else was saved in between, so servers sharing a database count together.
 */
export class AiUsageStore implements AiUsageLedger {
  private readonly store: AsyncStateStore<AiUsageState>;
  private queue: Promise<unknown> = Promise.resolve();

  private readonly now: () => Date;

  public constructor(options: { store: AsyncStateStore<AiUsageState>; now?: () => Date }) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
  }

  public reserve(request: AiUsageRequest, cap: AiUsageCap | undefined): Promise<string | undefined> {
    const id = randomUUID();
    const { at, task, provider, model } = request;
    return this.change((entries) => {
      if (cap && entries.filter((entry) => entry.at >= cap.since).length >= cap.limit) return undefined;
      // The server's own clock decides what is old, and the earlier of the two dates wins:
      // a request dated in the future must not remove what the monthly limit still counts.
      const asked = new Date(at);
      const since = keptSince(asked.getTime() < this.now().getTime() ? asked : this.now());
      return [...entries.filter((entry) => entry.at >= since), { id, at, task, provider, model }];
    }).then((added) => (added ? id : undefined));
  }

  public async settle(reservation: string, outcome: AiUsageOutcome | "not_sent"): Promise<void> {
    await this.change((entries) => {
      if (!entries.some((entry) => entry.id === reservation)) return undefined;
      if (outcome === "not_sent") return entries.filter((entry) => entry.id !== reservation);
      const { inputTokens, outputTokens, durationMs, ok } = outcome;
      return entries.map((entry) => (entry.id === reservation ? { ...entry, inputTokens, outputTokens, durationMs, ok } : entry));
    });
  }

  public entries(): Promise<AiUsageRecord[]> {
    return this.enqueue(async () => (await this.load()).entries);
  }

  public clear(): Promise<void> {
    return this.enqueue(() => this.store.clear());
  }

  public async close(): Promise<void> {
    await this.queue.catch(() => undefined);
    await this.store.close();
  }

  private async load(): Promise<{ entries: AiUsageRecord[]; revision: number }> {
    const found = await this.store.load();
    if (!found) return { entries: [], revision: 0 };
    if (found.state?.version !== 1 || !Array.isArray(found.state.entries)) {
      throw new Error("The AI usage record was written by a newer version of OpenRegulars");
    }
    return { entries: found.state.entries, revision: found.revision };
  }

  /** Saves what `next` returns, or nothing when it returns undefined. Says whether it saved. */
  private change(next: (entries: AiUsageRecord[]) => AiUsageRecord[] | undefined): Promise<boolean> {
    return this.enqueue(async () => {
      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        const { entries, revision } = await this.load();
        const changed = next(entries);
        if (!changed) return false;
        try {
          await this.store.save({ version: 1, entries: changed }, revision);
          return true;
        } catch (error) {
          if (!(error instanceof Error) || error.name !== "StateRevisionConflictError") throw error;
        }
      }
      throw new Error("The AI usage record is too busy to change");
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
