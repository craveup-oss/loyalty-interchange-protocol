import { EngineError } from "@loyalty-interchange/reference";
import type { GoogleSecretStore, MarketingConsentRecorder } from "./interfaces.js";
import { isPublicHostname } from "./redirect-uri.js";
import { googleSigningKey, readGoogleToken, signGoogleToken } from "./signing.js";

/** The public route: `GET` shows a button, `POST` records the no. No sign-in. */
export const GMAIL_UNSUBSCRIBE_PATH = "/unsubscribe/";
export const UNSUBSCRIBE_CONSENT_SOURCE = "unsubscribe_link";

const TOKEN_PURPOSE = "unsubscribe";

export type GmailPublicUrlCheck = { ok: true; base: string } | { ok: false; problem: string };

/** Unsubscribe links are opened from a guest's own phone or computer, so they need a public https address. */
export function checkGmailPublicUrl(value: string | undefined): GmailPublicUrlCheck {
  const problem = {
    ok: false as const,
    problem: "Set the public address of this server in Settings. It must start with https:// and use a domain name " +
      "that works from outside the restaurant, for example https://rewards.your-restaurant.com."
  };
  let url: URL;
  try {
    url = new URL(value?.trim() ?? "");
  } catch {
    return problem;
  }
  if (url.protocol !== "https:" || !isPublicHostname(url.hostname) || url.username || url.password || url.search || url.hash) {
    return problem;
  }
  return { ok: true, base: `${url.origin}${url.pathname.replace(/\/+$/, "")}` };
}

/** Never expires: a guest must be able to say no from any message, however old. */
export function createUnsubscribeToken(key: string, memberId: string): string {
  return signGoogleToken(key, TOKEN_PURPOSE, memberId);
}

export function readUnsubscribeToken(key: string, token: string): string | undefined {
  return readGoogleToken(key, TOKEN_PURPOSE, token);
}

export function unsubscribeLink(publicUrl: string, key: string, memberId: string): string {
  const checked = checkGmailPublicUrl(publicUrl);
  if (!checked.ok) throw new Error(checked.problem);
  return `${checked.base}${GMAIL_UNSUBSCRIBE_PATH}${createUnsubscribeToken(key, memberId)}`;
}

export interface UnsubscribeResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`)
    .replace(/&#38;/g, "&amp;").replace(/&#60;/g, "&lt;").replace(/&#62;/g, "&gt;");
}

function page(status: number, title: string, content: string, extraHeaders: Record<string, string> = {}): UnsubscribeResponse {
  return {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex",
      ...extraHeaders
    },
    body: "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
      "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
      `<title>${title}</title></head><body><main><h1>${title}</h1>${content}</main></body></html>`
  };
}

/**
 * Handles the public unsubscribe route. A link this server signed gets the
 * same answer whether it belongs to a guest or to nobody, and every other link
 * gets one answer too, so the route cannot be used to find out who is a guest.
 */
export async function handleUnsubscribeRequest(input: {
  method: string;
  token: string;
  secrets: GoogleSecretStore;
  consent: MarketingConsentRecorder;
  restaurantName?: string;
}): Promise<UnsubscribeResponse> {
  const restaurant = escapeHtml(input.restaurantName?.trim() || "this restaurant");
  const method = input.method.toUpperCase();
  if (!["GET", "HEAD", "POST"].includes(method)) {
    return page(405, "This link cannot be used that way", "<p>Open the link from your email again.</p>", { allow: "GET, HEAD, POST" });
  }
  const memberId = readUnsubscribeToken(await googleSigningKey(input.secrets), input.token);
  if (memberId === undefined) {
    return page(400, "This link is incomplete",
      "<p>Nothing was changed. Part of the link is missing, which can happen when it is copied or split over two lines.</p>" +
      `<p>Open the whole link from the email again. Or reply to the email and say that you want no more marketing emails from ${restaurant}.</p>`);
  }
  if (method === "GET" || method === "HEAD") {
    // Opening the link changes nothing: mail scanners open links before the guest does.
    return page(200, "Stop marketing emails?",
      `<p>Press the button to stop marketing emails from ${restaurant}.</p>` +
      "<form method=\"post\"><button type=\"submit\">Stop these emails</button></form>");
  }
  try {
    await input.consent.setMarketingConsent(memberId, false, UNSUBSCRIBE_CONSENT_SOURCE);
  } catch (error) {
    const gone = error instanceof EngineError && (error.code === "member_not_found" || error.code === "member_not_active");
    if (!gone) {
      return page(503, "That did not work", "<p>Your choice could not be saved just now. Please try again in a few minutes.</p>");
    }
  }
  return page(200, "You are unsubscribed",
    `<p>You will not get marketing emails from ${restaurant} any more. You do not need to do anything else.</p>`);
}
