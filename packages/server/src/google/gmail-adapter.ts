import type { Member } from "@loyalty-interchange/protocol";
import type { ConnectorDelivery, MessagingConnectorAdapter } from "../engagement.js";
import type { GoogleConnection } from "./connection.js";
import {
  GMAIL_DAY_MS,
  GMAIL_POSTAL_ADDRESS_NEEDED,
  GMAIL_SENDING_NOT_ALLOWED,
  gmailLimits,
  gmailMarketingFooter
} from "./gmail-rules.js";
import {
  GoogleConnectorError,
  type GmailContact,
  type GmailContactLookup,
  type GmailSettingsStore,
  type GoogleSecretStore
} from "./interfaces.js";
import { GmailMessageError, buildGmailMessage, encodeGmailRaw, type GmailMailbox } from "./mime.js";
import { googlePermissionsIn } from "./permissions.js";
import type { GmailSendLog, GmailSendOutcome } from "./send-log.js";
import { googleSigningKey } from "./signing.js";
import { checkGmailPublicUrl, unsubscribeLink } from "./unsubscribe.js";

export interface GmailMessagingAdapterOptions {
  connection: GoogleConnection;
  settings: GmailSettingsStore;
  secrets: GoogleSecretStore;
  log: GmailSendLog;
  /** Where a guest's address comes from. The default reads the member record. */
  contactFor?: GmailContactLookup;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number;
}

/**
 * Thrown for a delivery that did not go out. The text ends up in the stored
 * delivery record, so it is a fixed sentence for the owner: it never holds a
 * guest's name or address, or anything Google said.
 */
export class GmailDeliveryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "GmailDeliveryError";
  }
}

export const GMAIL_NEEDS_A_LOOK =
  "Google may or may not have sent this message. Look in the Sent folder of the connected mail account before sending it again.";
const UNREACHABLE = "Google could not be reached. The message was not sent and will be tried again.";
const SLOW_DOWN = "Google asked OpenRegulars to slow down. The message was not sent and will be tried again.";
const REFUSED = "Google refused to send from the connected account. The message was not sent. Check that the account is allowed to send mail.";
const NOT_ACCEPTED = "Google did not accept this message, so it was not sent. Check the guest's email address and the text.";
const LIMIT_REACHED =
  "The daily sending limit is reached, so this message was not sent to this guest. It will not go out later by itself. " +
  "When you send it again, choose only the guests who have not had it.";
const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"]);
/** Failures that happen before any byte of the request leaves, so Google cannot have the message. */
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

type Attempt = { outcome: GmailSendOutcome; failure?: string; unauthorized?: boolean };

/** One message as the guest will get it. Shown to the owner before they confirm a send. */
export interface GmailMessagePreview {
  from: GmailMailbox;
  to: GmailMailbox;
  subject: string;
  /** The text with the marketing footer already added. */
  text: string;
  unsubscribeUrl?: string;
}

function neverConnected(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const { code, cause, errors } = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof code === "string" && NEVER_CONNECTED.has(code)) return true;
  if (Array.isArray(errors) && errors.length > 0) return errors.every((inner) => neverConnected(inner, depth + 1));
  return neverConnected(cause, depth + 1);
}

function defaultContact(member: Member): GmailContact {
  const attributes = member.attributes ?? {};
  const name = attributes["name"] ?? attributes["display_name"];
  return {
    ...(typeof attributes["email"] === "string" ? { email: attributes["email"] } : {}),
    ...(typeof name === "string" ? { name } : {})
  };
}

/** A name that is unusable in a header is left out; the message still goes to the address. */
function usableName(name: string | undefined): string | undefined {
  const cleaned = name?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return cleaned && cleaned.length <= 100 ? cleaned : undefined;
}

/**
 * Sends message jobs through the connected Gmail account, one email per
 * guest. Consent is checked by the message job before this is called; this
 * adds the marketing footer and headers, the limits, and the guard against
 * sending twice.
 */
export class GmailMessagingAdapter implements MessagingConnectorAdapter {
  public readonly type = "gmail";
  public readonly requiresSecret = false;
  private readonly options: GmailMessagingAdapterOptions;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly timeoutMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestAt: number | undefined;

  public constructor(options: GmailMessagingAdapterOptions) {
    this.options = options;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  public deliver(input: { delivery: ConnectorDelivery }): Promise<void> {
    // One at a time, so the spacing and the daily count hold across jobs running together.
    const run = this.queue.then(() => this.deliverOne(input.delivery));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Who the message is from, who gets it, its subject and its full text. Sends and records nothing. */
  public async preview(delivery: ConnectorDelivery): Promise<GmailMessagePreview> {
    const preview = await this.compose(delivery);
    this.build(preview);
    return preview;
  }

  private async deliverOne(delivery: ConnectorDelivery): Promise<void> {
    const { log } = this.options;
    const settings = await this.options.settings.read();
    const limits = gmailLimits(settings);
    const raw = encodeGmailRaw(this.build(await this.compose(delivery)));
    const known = log.decided(delivery.message_id);
    if (known === "already_sent") return;
    if (known === "needs_review") throw new GmailDeliveryError(GMAIL_NEEDS_A_LOOK);
    if (log.sentSince(new Date(this.now() - GMAIL_DAY_MS)) >= limits.dailyLimit) throw new GmailDeliveryError(LIMIT_REACHED);
    const token = await this.token();
    const last = Math.max(this.lastRequestAt ?? 0, log.lastSentAt() ?? 0);
    const wait = last + limits.spacingMs - this.now();
    if (wait > 0) await this.sleep(wait);
    // Written down only now, so the record is open for the length of the request and no longer.
    const decision = await log.begin(delivery.message_id, delivery.member.member_id, new Date(this.now()));
    if (decision === "already_sent") return;
    if (decision === "needs_review") throw new GmailDeliveryError(GMAIL_NEEDS_A_LOOK);
    let attempt: Attempt;
    try {
      attempt = await this.post(raw, token);
      if (attempt.unauthorized) {
        // The token ran out early. Google did not take the message, so one more try is safe.
        this.options.connection.forgetAccessToken(token);
        attempt = await this.post(raw, await this.token());
      }
    } catch (error) {
      // Thrown only by the token refresh after Google answered 401, so Google did not take the message.
      await log.finish(delivery.message_id, { kind: "not_accepted" }, new Date(this.now()));
      throw error;
    }
    await log.finish(delivery.message_id, attempt.outcome, new Date(this.now()));
    if (attempt.outcome.kind !== "sent") {
      throw new GmailDeliveryError(attempt.outcome.kind === "unknown" ? GMAIL_NEEDS_A_LOOK : attempt.failure ?? NOT_ACCEPTED);
    }
  }

  private async compose(delivery: ConnectorDelivery): Promise<GmailMessagePreview> {
    const settings = await this.options.settings.read();
    const from = settings.connection?.email;
    if (!from) throw new GmailDeliveryError("No mail account is connected. Connect one in Settings, then send again.");
    if (!googlePermissionsIn(settings.connection?.scopes ?? []).send_mail) throw new GmailDeliveryError(GMAIL_SENDING_NOT_ALLOWED);
    const contact = (this.options.contactFor ?? defaultContact)(delivery.member);
    if (!contact?.email) throw new GmailDeliveryError("This guest has no email address, so nothing was sent.");
    const { subject, text } = delivery.content;
    if (typeof subject !== "string" || typeof text !== "string") {
      throw new GmailDeliveryError("The message needs a subject and text.");
    }
    const marketing = delivery.purpose === "marketing";
    if (marketing && !settings.postal_address?.trim()) throw new GmailDeliveryError(GMAIL_POSTAL_ADDRESS_NEEDED);
    const link = marketing && checkGmailPublicUrl(settings.public_url).ok
      ? unsubscribeLink(settings.public_url ?? "", await googleSigningKey(this.options.secrets), delivery.member.member_id)
      : undefined;
    const name = usableName(contact.name);
    const senderName = usableName(settings.sender_name);
    return {
      from: { email: from, ...(senderName ? { name: senderName } : {}) },
      to: { email: contact.email.trim(), ...(name ? { name } : {}) },
      subject,
      text: marketing
        ? `${text.replace(/\s+$/, "")}\n${gmailMarketingFooter({ senderName, postalAddress: settings.postal_address ?? "", unsubscribeUrl: link })}`
        : text,
      ...(link ? { unsubscribeUrl: link } : {})
    };
  }

  private build(message: GmailMessagePreview): string {
    try {
      return buildGmailMessage({ ...message, date: new Date(this.now()) });
    } catch (error) {
      if (error instanceof GmailMessageError) throw new GmailDeliveryError(error.message);
      throw error;
    }
  }

  private async token(): Promise<string> {
    try {
      return await this.options.connection.accessToken();
    } catch (error) {
      // These messages are already fixed sentences for the owner.
      throw new GmailDeliveryError(error instanceof GoogleConnectorError ? error.message : UNREACHABLE);
    }
  }

  private async post(raw: string, token: string): Promise<Attempt> {
    this.lastRequestAt = this.now();
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.connection.endpoints.gmailSend, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ raw }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (error) {
      return neverConnected(error)
        ? { outcome: { kind: "not_accepted" }, failure: UNREACHABLE }
        : { outcome: { kind: "unknown" } };
    }
    const body = await response.json().catch(() => undefined) as
      | { id?: unknown; threadId?: unknown; error?: { errors?: Array<{ reason?: unknown }> } }
      | undefined;
    if (response.ok) {
      // Without Gmail's id there is no proof the message was taken.
      return typeof body?.id === "string" && body.id
        ? {
            outcome: {
              kind: "sent",
              gmail_message_id: body.id,
              ...(typeof body.threadId === "string" ? { gmail_thread_id: body.threadId } : {})
            }
          }
        : { outcome: { kind: "unknown" } };
    }
    // A server error does not say whether the message was taken before things went wrong.
    if (response.status >= 500) return { outcome: { kind: "unknown" } };
    if (response.status === 401) return { outcome: { kind: "not_accepted" }, failure: REFUSED, unauthorized: true };
    const reason = body?.error?.errors?.[0]?.reason;
    const slowDown = response.status === 429 || (typeof reason === "string" && RATE_REASONS.has(reason));
    return {
      outcome: { kind: "not_accepted" },
      failure: slowDown ? SLOW_DOWN : response.status === 403 ? REFUSED : NOT_ACCEPTED
    };
  }
}
