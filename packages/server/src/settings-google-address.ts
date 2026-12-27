import { isLoopbackHost } from "./google/endpoints.js";
import { googleRedirectUriFor, type GoogleRedirectUriCheck } from "./google/redirect-uri.js";
import { PUBLIC_URL_ENV } from "./settings-context.js";

/** The page's own address as the browser gave it, up to where /admin/ starts. */
function pageAddress(page: unknown): URL | undefined {
  if (typeof page !== "string" || page.length > 300) return undefined;
  try {
    const url = new URL(page);
    const plain = (url.protocol === "https:" || url.protocol === "http:") && !url.search && !url.hash;
    return plain ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where Google may send the owner back. It has to be the address Admin is open
 * at, because only that browser tab can finish the sign-in. The page says where
 * it is, and that is believed only for this computer itself; any other address
 * must be the one whoever runs the server configured. No request header is read.
 */
export function googleReturnAddress(publicUrl: string | undefined, page: unknown): GoogleRedirectUriCheck {
  const opened = pageAddress(page);
  if (!opened) {
    return {
      ok: false,
      problem: "Google cannot be connected from the address Admin is open at.",
      fix: "Open Admin directly at the server's own http:// or https:// address."
    };
  }
  if (opened.pathname !== "/") {
    return {
      ok: false,
      problem: `This server is reached under a path, ${opened.pathname}, and Google cannot be connected there yet.`,
      fix: "Ask whoever runs the server to give OpenRegulars an address of its own, such as https://rewards.your-restaurant.com, with no path after it."
    };
  }
  if (publicUrl !== undefined) {
    if (opened.origin === publicUrl) return googleRedirectUriFor(publicUrl);
    return {
      ok: false,
      problem: `Admin is open at ${opened.origin}, but Google sends you back to this server's public address, ${publicUrl}.`,
      fix: `Open Admin at ${publicUrl}/admin/ and continue there.`
    };
  }
  if (isLoopbackHost(opened.hostname)) return googleRedirectUriFor(opened.origin);
  return {
    ok: false,
    problem: "OpenRegulars does not know this server's public address yet, so it cannot say where Google should send you back.",
    fix: `Ask whoever runs the server to set ${PUBLIC_URL_ENV} to the address you use to open Admin, such as ` +
      "https://rewards.your-restaurant.com, and to restart it."
  };
}
