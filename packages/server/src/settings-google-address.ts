import { isLoopbackHost } from "./google/endpoints.js";
import { GOOGLE_CALLBACK_PATH, checkGoogleRedirectUri, type GoogleRedirectUriCheck } from "./google/redirect-uri.js";
import { PUBLIC_URL_ENV } from "./settings-context.js";

const ADDRESS = /^(https?:\/\/[^/?#\\\s]+)(.*)$/s;
/** A path the server may be mounted under, or nothing: the same shape the server accepts for its mountPath. */
const MOUNT_PATH = /^(\/(?!\.{1,2}(\/|$))[A-Za-z0-9._~-]+)*\/?$/;

/** Where Admin is open, as the browser gave it: the origin, and the path in front of /admin/. */
function openedAt(page: unknown): { origin: string; hostname: string; mount: string } | undefined {
  if (typeof page !== "string" || page.length > 300) return undefined;
  const [, start, path] = ADDRESS.exec(page) ?? [];
  if (start === undefined || path === undefined || !MOUNT_PATH.test(path)) return undefined;
  try {
    const { origin, hostname } = new URL(start);
    return { origin, hostname, mount: path.replace(/\/$/, "") };
  } catch {
    return undefined;
  }
}

/**
 * Where Google may send the owner back. It has to be the address Admin is open
 * at, because only that browser tab can finish the sign-in. The page says where
 * it is, and that is believed only for this computer itself; any other address
 * must be the one whoever runs the server configured. The path the page adds
 * only says where on that same server Admin is. No request header is read.
 */
export function googleReturnAddress(publicUrl: string | undefined, page: unknown): GoogleRedirectUriCheck {
  const opened = openedAt(page);
  if (!opened) {
    return {
      ok: false,
      problem: "Google cannot be connected from the address Admin is open at.",
      fix: "Open Admin directly at the server's own http:// or https:// address."
    };
  }
  const callback = `${opened.mount}${GOOGLE_CALLBACK_PATH}`;
  if (publicUrl !== undefined) {
    if (opened.origin === publicUrl) return checkGoogleRedirectUri(`${publicUrl}${callback}`);
    return {
      ok: false,
      problem: `Admin is open at ${opened.origin}, but Google sends you back to this server's public address, ${publicUrl}.`,
      fix: `Open Admin at ${publicUrl}${opened.mount}/admin/ and continue there.`
    };
  }
  if (isLoopbackHost(opened.hostname)) return checkGoogleRedirectUri(`${opened.origin}${callback}`);
  return {
    ok: false,
    problem: "OpenRegulars does not know this server's public address yet, so it cannot say where Google should send you back.",
    fix: `Ask whoever runs the server to set ${PUBLIC_URL_ENV} to the address you use to open Admin, such as ` +
      "https://rewards.your-restaurant.com, and to restart it."
  };
}
