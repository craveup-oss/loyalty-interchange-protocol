import type { GoogleConnectionStatus } from "./permissions.js";
import type { GmailSettings } from "./interfaces.js";
import { checkGmailPublicUrl } from "./unsubscribe.js";

/**
 * Well under Google's published limits (500 a day for a personal account,
 * 2,000 for a paid Workspace account), because the owner's own mail shares them.
 */
export const GMAIL_DAILY_LIMIT_DEFAULT = 100;
export const GMAIL_DAILY_LIMIT_MAX = 2000;
/** Google publishes no figure for spacing; this is a cautious choice, not a documented one. */
export const GMAIL_SPACING_SECONDS_DEFAULT = 3;
const SPACING_SECONDS_MIN = 1;
const SPACING_SECONDS_MAX = 600;
export const GMAIL_DAY_MS = 24 * 60 * 60_000;

function wholeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/** The limits in force. A stored value that makes no sense falls back to the cautious default. */
export function gmailLimits(settings: GmailSettings): { dailyLimit: number; spacingMs: number } {
  const daily = wholeNumber(settings.daily_limit);
  const spacing = wholeNumber(settings.spacing_seconds);
  return {
    dailyLimit: daily === undefined || daily < 1 ? GMAIL_DAILY_LIMIT_DEFAULT : Math.min(daily, GMAIL_DAILY_LIMIT_MAX),
    spacingMs: 1000 * (spacing === undefined
      ? GMAIL_SPACING_SECONDS_DEFAULT
      : Math.min(Math.max(spacing, SPACING_SECONDS_MIN), SPACING_SECONDS_MAX))
  };
}

export type GmailQueueCheck =
  | { ok: true; remaining_today: number; unsubscribe: "link" | "reply" | "none" }
  | { ok: false; problem: string };

export const GMAIL_SENDING_NOT_ALLOWED =
  "OpenRegulars is not allowed to send from the connected address. Open Settings and choose Allow next to sending mail.";

export const GMAIL_POSTAL_ADDRESS_NEEDED =
  "Add the restaurant's postal address in Settings before sending marketing email. It is printed at the bottom of every marketing message.";

/** Why a marketing message to this many guests cannot go: without a public address there is no link to stop it. */
export function marketingLinkProblem(settings: GmailSettings, recipients: number): string | undefined {
  if (recipients <= 1 || checkGmailPublicUrl(settings.public_url).ok) return undefined;
  return `This message would go to ${recipients} guests, and each of them needs a link to stop these emails. ` +
    "That link only works when this server has a public address. Set the public address of this server in Settings " +
    "(it must start with https://). Until then you can send to one guest at a time.";
}

/**
 * Run before a message is queued, so the owner hears about a problem before
 * anything is sent. `recipients` is the number of guests who would get it,
 * after the consent check.
 */
export function checkGmailQueue(input: {
  settings: GmailSettings;
  connection: GoogleConnectionStatus;
  purpose: "marketing" | "transactional";
  recipients: number;
  /** `GmailSendLog.sentSince` for the last 24 hours. */
  sentInLastDay: number;
}): GmailQueueCheck {
  const { settings, connection, purpose, recipients } = input;
  if (connection.state === "not_set_up") {
    return { ok: false, problem: "Email is not set up yet. Add the Google client in Settings, then connect the mail account." };
  }
  if (connection.state === "ready_to_connect") {
    return { ok: false, problem: "No mail account is connected. Open Settings and choose Connect." };
  }
  if (connection.state !== "connected") {
    return { ok: false, problem: "The mail account needs to be connected again. Open Settings and choose Connect again." };
  }
  if (!connection.permissions.send_mail) return { ok: false, problem: GMAIL_SENDING_NOT_ALLOWED };
  if (recipients < 1) return { ok: false, problem: "Nobody would get this message. Choose guests who agreed to emails." };
  const marketing = purpose === "marketing";
  if (marketing && !settings.postal_address?.trim()) return { ok: false, problem: GMAIL_POSTAL_ADDRESS_NEEDED };
  const noLink = marketing ? marketingLinkProblem(settings, recipients) : undefined;
  if (noLink) return { ok: false, problem: noLink };
  const { dailyLimit } = gmailLimits(settings);
  const remaining = Math.max(0, dailyLimit - input.sentInLastDay);
  if (recipients > remaining) {
    return {
      ok: false,
      problem: `You can send ${remaining} more ${remaining === 1 ? "email" : "emails"} in the next 24 hours ` +
        `(the limit in Settings is ${dailyLimit} a day). This message would go to ${recipients} ` +
        `${recipients === 1 ? "guest" : "guests"}. Choose fewer guests or send it later.`
    };
  }
  return { ok: true, remaining_today: remaining, unsubscribe: !marketing ? "none" : checkGmailPublicUrl(settings.public_url).ok ? "link" : "reply" };
}

/** The lines under every marketing message: who sent it, where they are, and how to stop it. */
export function gmailMarketingFooter(input: {
  senderName?: string | undefined;
  postalAddress: string;
  unsubscribeUrl?: string | undefined;
}): string {
  const sender = input.senderName?.trim();
  return [
    "",
    "-- ",
    ...(sender ? [sender] : []),
    input.postalAddress.trim(),
    `You are getting this email because you agreed to emails from ${sender || "us"}.`,
    input.unsubscribeUrl
      ? `To stop these emails, open this link: ${input.unsubscribeUrl}`
      : "To stop these emails, reply to this email and say so."
  ].join("\n");
}
