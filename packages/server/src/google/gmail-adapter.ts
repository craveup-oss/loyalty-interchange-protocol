import type { Member } from "@loyalty-interchange/protocol";
import type { ConnectorDelivery, ConnectorDeliveryInput, MessagingConnectorAdapter } from "../engagement.js";
import type { GoogleConnection } from "./connection.js";
import { composeGmailMessage, type GmailMessagePreview } from "./gmail-compose.js";
import {
  ADDRESS_CHANGED,
  CONNECTION_CHANGED,
  GMAIL_NEEDS_A_LOOK,
  GmailDeliveryError,
  LIMIT_REACHED,
  NOT_ACCEPTED,
  deliveryFailure
} from "./gmail-errors.js";
import { requestGmailSend, type GmailRequestResult } from "./gmail-request.js";
import { GMAIL_DAY_MS, gmailLimits } from "./gmail-rules.js";
import type { GmailContactLookup, GmailSettingsStore, GoogleSecretStore } from "./interfaces.js";
import { GmailMessageError, buildGmailMessage, encodeGmailRaw } from "./mime.js";
import { GMAIL_RECORD_DAYS, sentRecordMayBeGone, type GmailSendLog } from "./send-log.js";

export interface GmailMessagingAdapterOptions {
  connection: GoogleConnection;
  settings: GmailSettingsStore;
  secrets: GoogleSecretStore;
  log: GmailSendLog;
  /** Where a guest's address comes from. */
  contactFor: GmailContactLookup;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  /** Milliseconds that only ever count up, whatever happens to the computer's clock. */
  ticks?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number;
}

export type GmailDeliveryInput = Pick<ConnectorDeliveryInput, "delivery" | "recipients" | "queued_at" | "recheck">;

const TOO_OLD = `This message was queued more than ${GMAIL_RECORD_DAYS} days ago. OpenRegulars no longer knows whether it already went out, ` +
  "so it was not sent. Look in the Sent folder, and write a new message if it is still needed.";

/** How much of the spacing is left. A clock that was set back never makes it longer, and never skips it. */
function spacingLeft(spacingMs: number, elapsedMs: number): number {
  if (elapsedMs >= spacingMs) return 0;
  return elapsedMs >= 0 ? spacingMs - elapsedMs : spacingMs;
}

/** True when the message went out before, so there is nothing left to do. */
function alreadySent(known: ReturnType<GmailSendLog["decided"]> | "send"): boolean {
  if (known === "needs_review") throw new GmailDeliveryError(GMAIL_NEEDS_A_LOOK);
  return known === "already_sent";
}

/**
 * Sends message jobs through the connected Gmail account, one email per
 * guest. Whether a guest may get the message is the message job's decision;
 * this asks again right before the message leaves, and adds the marketing
 * footer and headers, the limits, and the guard against sending twice.
 */
export class GmailMessagingAdapter implements MessagingConnectorAdapter {
  public readonly type = "gmail";
  public readonly requiresSecret = false;
  private readonly options: GmailMessagingAdapterOptions;
  private readonly now: () => number;
  private readonly ticks: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestAt: number | undefined;

  public constructor(options: GmailMessagingAdapterOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.ticks = options.ticks ?? (() => performance.now());
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  public addressFor(member: Member): string | undefined {
    return this.options.contactFor(member)?.email?.trim();
  }

  public deliver(input: GmailDeliveryInput): Promise<void> {
    // One at a time, so the spacing and the daily count hold across jobs running together.
    const run = this.queue.then(() => this.deliverOne(input)).catch((error: unknown) => {
      throw deliveryFailure(error);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Who the message is from, who gets it, its subject and its full text. Sends
   * and records nothing. `recipients` is how many guests the message is for.
   */
  public async preview(delivery: ConnectorDelivery, recipients: number): Promise<GmailMessagePreview> {
    const preview = await this.compose(delivery, recipients);
    this.build(preview);
    return preview;
  }

  private async deliverOne(input: GmailDeliveryInput): Promise<void> {
    const { connection, log } = this.options;
    const id = input.delivery.message_id;
    // Read again: this may have waited behind other messages since it was handed over.
    const message = await this.compose({ ...input.delivery, member: input.recheck() }, input.recipients);
    const raw = encodeGmailRaw(this.build(message));
    if (alreadySent(log.decided(id))) return;
    if (sentRecordMayBeGone(input.queued_at, this.now())) throw new GmailDeliveryError(TOO_OLD);
    const limits = gmailLimits(await this.options.settings.read());
    if (log.sentSince(new Date(this.now() - GMAIL_DAY_MS)) >= limits.dailyLimit) throw new GmailDeliveryError(LIMIT_REACHED);
    await connection.accessToken();
    await this.waitForTurn(limits.spacingMs);

    /** Throws unless this message may still go to this guest from this account. Awaits nothing. */
    const confirm = (token?: string): void => {
      if (this.addressFor(input.recheck()) !== message.to.email) throw new GmailDeliveryError(ADDRESS_CHANGED);
      if (!connection.isConnectedAs(message.from.email, token)) throw new GmailDeliveryError(CONNECTION_CHANGED);
    };
    confirm();
    const token = await connection.accessToken();
    confirm(token);
    // Written down only now, so the record is open for the length of the request and no longer.
    if (alreadySent(await log.begin(id, input.delivery.member.member_id, new Date(this.now())))) return;
    const { outcome, failure } = await this.request(raw, token, confirm).catch(async (error: unknown) => {
      // Thrown only when no request left, or after Google answered 401, so Google does not have the message.
      await log.finish(id, { kind: "not_accepted" }, new Date(this.now()));
      throw error;
    });
    await log.finish(id, outcome, new Date(this.now()));
    if (outcome.kind === "unknown") throw new GmailDeliveryError(GMAIL_NEEDS_A_LOOK);
    if (outcome.kind === "not_accepted") throw new GmailDeliveryError(failure ?? NOT_ACCEPTED);
  }

  private async request(raw: string, token: string, confirm: (token: string) => void): Promise<GmailRequestResult> {
    const attempt = (current: string): Promise<GmailRequestResult> => {
      // Saving the attempt or renewing the access took time, so this is asked last.
      confirm(current);
      this.lastRequestAt = this.ticks();
      return requestGmailSend({
        fetch: this.options.fetch ?? globalThis.fetch,
        url: this.options.connection.endpoints.gmailSend,
        token: current,
        raw,
        timeoutMs: this.options.timeoutMs ?? 20_000
      });
    };
    const first = await attempt(token);
    if (!first.unauthorized) return first;
    // The token ran out early. Google did not take the message, so one more try is safe.
    this.options.connection.forgetAccessToken(token);
    return attempt(await this.options.connection.accessToken());
  }

  private async waitForTurn(spacingMs: number): Promise<void> {
    const lastSentAt = this.options.log.lastSentAt();
    const wait = Math.max(
      this.lastRequestAt === undefined ? 0 : spacingLeft(spacingMs, this.ticks() - this.lastRequestAt),
      // Covers a restart, when only the record is left.
      lastSentAt === undefined ? 0 : spacingLeft(spacingMs, this.now() - lastSentAt)
    );
    if (wait > 0) await this.sleep(wait);
  }

  private async compose(delivery: ConnectorDelivery, recipients: number): Promise<GmailMessagePreview> {
    return composeGmailMessage({
      settings: await this.options.settings.read(),
      secrets: this.options.secrets,
      contact: this.options.contactFor(delivery.member),
      delivery,
      recipients
    });
  }

  private build(message: GmailMessagePreview): string {
    try {
      return buildGmailMessage({ ...message, date: new Date(this.now()) });
    } catch (error) {
      if (error instanceof GmailMessageError) throw new GmailDeliveryError(error.message);
      throw error;
    }
  }
}
