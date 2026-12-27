import type { AsyncStateStore } from "@loyalty-interchange/storage";

export interface GmailSendAttempt {
  /** The delivery id from the message job. */
  message_id: string;
  member_id: string;
  state: "sending" | "sent" | "needs_review";
  at: string;
  /** Gmail's own ids. Removed when the guest is erased. */
  gmail_message_id?: string;
  gmail_thread_id?: string;
}

export interface GmailSendLogState {
  version: 1;
  attempts: GmailSendAttempt[];
}

export type GmailSendOutcome =
  | { kind: "sent"; gmail_message_id?: string; gmail_thread_id?: string }
  /** Google clearly did not take the message, so it may be tried again. */
  | { kind: "not_accepted" }
  /** Nobody knows whether Google took it. It is never tried again by itself. */
  | { kind: "unknown" };

export const GMAIL_RECORD_DAYS = 7;
const KEEP_SENT_MS = GMAIL_RECORD_DAYS * 24 * 60 * 60_000;

/** True when a message queued at this time may have been sent and its record dropped since. */
export function sentRecordMayBeGone(queuedAt: string, now: number): boolean {
  // Written so that a time nobody can read counts as too old.
  return !(Date.parse(queuedAt) > now - KEEP_SENT_MS);
}

/**
 * Remembers every message handed to Google, written down before the request
 * is made. This is what stops a retry, a second run, or a restart from
 * sending the same message twice. It holds ids and times only: no address,
 * name, subject or text.
 */
export class GmailSendLog {
  private readonly store: AsyncStateStore<GmailSendLogState>;
  private attempts: GmailSendAttempt[];
  private revision: number;
  private queue: Promise<unknown> = Promise.resolve();
  private unsavedErasures: ReadonlySet<string> = new Set();
  /** Erased guests. An attempt still open for one of them ends without Gmail's ids. */
  private forgotten: ReadonlySet<string> = new Set();

  private constructor(store: AsyncStateStore<GmailSendLogState>, state: GmailSendLogState, revision: number) {
    this.store = store;
    this.attempts = state.attempts;
    this.revision = revision;
  }

  public static async create(options: { store: AsyncStateStore<GmailSendLogState> }): Promise<GmailSendLog> {
    const loaded = await options.store.load();
    if (loaded && loaded.state.version !== 1) throw new Error("Stored Gmail send record is incompatible");
    // An attempt still open when the server starts was cut off mid-request: nobody knows if Google took it.
    const attempts = (loaded?.state.attempts ?? []).map((attempt) =>
      attempt.state === "sending" ? { ...attempt, state: "needs_review" as const } : attempt);
    return new GmailSendLog(options.store, { version: 1, attempts }, loaded?.revision ?? 0);
  }

  /** What is already known about a message, without recording anything. */
  public decided(messageId: string): "already_sent" | "needs_review" | undefined {
    const state = this.attempts.find(({ message_id }) => message_id === messageId)?.state;
    return state === "sent" ? "already_sent" : state === "needs_review" ? "needs_review" : undefined;
  }

  /** Call before sending. Only "send" allows the request to Google. */
  public begin(messageId: string, memberId: string, now: Date): Promise<"send" | "already_sent" | "needs_review"> {
    return this.exclusive(async () => {
      const existing = this.attempts.find(({ message_id }) => message_id === messageId);
      if (existing?.state === "sent") return "already_sent";
      if (existing?.state === "needs_review") return "needs_review";
      const before = this.attempts;
      const cutoff = now.getTime() - KEEP_SENT_MS;
      this.attempts = existing
        // Still open from an earlier try: it was cut off, or another run is sending it right now.
        ? before.map((attempt) => attempt === existing ? { ...attempt, state: "needs_review" as const } : attempt)
        : [
            ...before.filter((attempt) => attempt.state !== "sent" || Date.parse(attempt.at) > cutoff),
            { message_id: messageId, member_id: memberId, state: "sending" as const, at: now.toISOString() }
          ];
      try {
        await this.save();
      } catch (error) {
        this.attempts = before;
        throw error;
      }
      return existing ? "needs_review" : "send";
    });
  }

  /** Call after the request to Google. What happened stays true in memory even if it cannot be saved. */
  public finish(messageId: string, outcome: GmailSendOutcome, now: Date): Promise<void> {
    return this.exclusive(async () => {
      this.attempts = this.attempts.flatMap((attempt): GmailSendAttempt[] => {
        if (attempt.message_id !== messageId) return [attempt];
        if (outcome.kind === "not_accepted") return [];
        if (outcome.kind === "unknown") return [{ ...attempt, state: "needs_review", at: now.toISOString() }];
        const sent = { ...attempt, state: "sent" as const, at: now.toISOString() };
        if (this.forgotten.has(attempt.member_id)) return [sent];
        return [{
          ...sent,
          ...(outcome.gmail_message_id ? { gmail_message_id: outcome.gmail_message_id } : {}),
          ...(outcome.gmail_thread_id ? { gmail_thread_id: outcome.gmail_thread_id } : {})
        }];
      });
      // On disk the attempt stays open if this fails, which a restart reads as "needs a look", never as "send again".
      await this.save().catch(() => undefined);
    });
  }

  /** Messages that went out, or may have, since a moment. Used for the daily limit. */
  public sentSince(since: Date): number {
    return this.attempts.filter(({ at }) => Date.parse(at) >= since.getTime()).length;
  }

  /** When a message last went out, or may have. */
  public lastSentAt(): number | undefined {
    const times = this.attempts.map(({ at }) => Date.parse(at));
    return times.length > 0 ? Math.max(...times) : undefined;
  }

  public needingReview(): GmailSendAttempt[] {
    return structuredClone(this.attempts.filter(({ state }) => state === "needs_review"));
  }

  /**
   * The owner looked in the Sent folder and says whether the message is there.
   * This settles the record only. A message job that has used up its attempts
   * stays as it is: it is neither marked delivered nor sent again.
   */
  public settle(messageId: string, outcome: "sent" | "not_sent", now: Date): Promise<boolean> {
    return this.exclusive(async () => {
      const before = this.attempts;
      const target = before.find((attempt) => attempt.message_id === messageId && attempt.state === "needs_review");
      if (!target) return false;
      this.attempts = outcome === "sent"
        ? before.map((attempt) => attempt === target ? { ...attempt, state: "sent" as const, at: now.toISOString() } : attempt)
        : before.filter((attempt) => attempt !== target);
      try {
        await this.save();
      } catch (error) {
        this.attempts = before;
        throw error;
      }
      return true;
    });
  }

  /**
   * Removes Gmail's ids for erased guests. What is left is what the delivery
   * record already holds. Call it once the erase is saved, and at startup with
   * every erased guest.
   */
  public forgetMembers(memberIds: ReadonlySet<string>): Promise<void> {
    this.forgotten = new Set([...this.forgotten, ...memberIds]);
    return this.exclusive(async () => {
      const before = this.attempts;
      if (!before.some((attempt) => memberIds.has(attempt.member_id) && hasGmailIds(attempt))) return;
      this.unsavedErasures = memberIds;
      this.attempts = before.map((attempt) => {
        if (!memberIds.has(attempt.member_id)) return attempt;
        const { gmail_message_id: _message, gmail_thread_id: _thread, ...rest } = attempt;
        return rest;
      });
      try {
        await this.save();
      } catch (error) {
        this.attempts = before;
        throw error;
      } finally {
        this.unsavedErasures = new Set();
      }
    });
  }

  /** True while Gmail's ids for this guest may be stored, an erasure is being saved, or a message to them is going out. */
  public holdsDetails(memberId: string): boolean {
    return this.unsavedErasures.has(memberId) ||
      this.attempts.some((attempt) => attempt.member_id === memberId && (attempt.state === "sending" || hasGmailIds(attempt)));
  }

  public async close(): Promise<void> {
    await this.queue;
    await this.store.close();
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async save(): Promise<void> {
    this.revision = await this.store.save({ version: 1, attempts: this.attempts }, this.revision);
  }
}

function hasGmailIds(attempt: GmailSendAttempt): boolean {
  return attempt.gmail_message_id !== undefined || attempt.gmail_thread_id !== undefined;
}
