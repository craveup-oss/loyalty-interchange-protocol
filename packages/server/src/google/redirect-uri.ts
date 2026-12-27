import { isIP } from "node:net";
import { isLoopbackHost } from "./endpoints.js";

export type GoogleRedirectUriCheck =
  | { ok: true; uri: string }
  | { ok: false; problem: string; fix: string };

/** Where Google sends the owner back, under the address they use to open Admin. */
export const GOOGLE_CALLBACK_PATH = "/admin/api/v1/connect/google/callback";

/** Endings that are never on the public suffix list, which Google requires. */
const PRIVATE_ENDINGS = [".local", ".localdomain", ".internal", ".lan", ".home.arpa", ".localhost", ".test", ".example", ".invalid"];

/** A domain name that can be reached from outside the restaurant's own network. */
export function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return isIP(host) === 0 && host.includes(".") && !PRIVATE_ENDINGS.some((ending) => host.endsWith(ending));
}

function refused(problem: string, fix: string): GoogleRedirectUriCheck {
  return { ok: false, problem, fix };
}

/**
 * Applies Google's published rules for redirect addresses before the owner is
 * sent to Google, so the mistake is explained here and not on Google's error page.
 */
export function checkGoogleRedirectUri(value: string): GoogleRedirectUriCheck {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return refused(
      "This is not a full address.",
      "Use the full address of this server, starting with https://, for example https://rewards.your-restaurant.com."
    );
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const loopback = isLoopbackHost(hostname);
  if (!loopback && isIP(hostname) !== 0) {
    return refused(
      "Google does not accept an address made of numbers. It needs a domain name.",
      "Give this server a domain name (for example rewards.your-restaurant.com) with HTTPS, and open Admin through it."
    );
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    return refused(
      "Google only sends people back to addresses that start with https://.",
      "Open Admin through its https:// address, or put this server behind HTTPS first. An address on this computer (http://localhost) also works."
    );
  }
  if (value.includes("*")) {
    return refused("The address contains a * character.", "Use one exact address without *.");
  }
  if (url.username || url.password) {
    return refused(
      "The address contains a user name or password.",
      "Remove the user name and password (the part before @) from the address."
    );
  }
  if (url.hash || value.includes("#")) {
    return refused("The address contains a # part.", "Remove the # and everything after it.");
  }
  if (/(^|[/\\])(\.\.|%2e%2e|\.%2e|%2e\.)([/\\]|$)/i.test(value.replace(/^[a-z]+:\/\/[^/]*/i, ""))) {
    return refused("The address contains \"..\".", "Use the plain address of this server without \"..\" in it.");
  }
  if (!loopback && !isPublicHostname(hostname)) {
    return refused(
      "Google only accepts a public domain name, and this one works only inside your own network.",
      "Give this server a public domain name (for example rewards.your-restaurant.com) with HTTPS, and open Admin through it."
    );
  }
  return { ok: true, uri: value.trim() };
}

/** The redirect address for the address the owner used to open Admin. */
export function googleRedirectUriFor(adminOrigin: string): GoogleRedirectUriCheck {
  let origin: string;
  try {
    origin = new URL(adminOrigin.trim()).origin;
  } catch {
    return checkGoogleRedirectUri(adminOrigin);
  }
  return checkGoogleRedirectUri(`${origin}${GOOGLE_CALLBACK_PATH}`);
}
