import { SettingsError } from "./settings-section.js";

const RELEASES = "https://github.com/craveup-oss/openregulars/releases/tag/";
const LATEST_RELEASE = "https://api.github.com/repos/craveup-oss/openregulars/releases/latest";
const RELEASE_TAG = /^v?(\d+\.\d+\.\d+)$/;
const VERSION = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/;
const CHECK_TIMEOUT_MS = 5_000;

export const UPDATE_CHECK_ENV = "LIP_UPDATE_CHECK";

/**
 * Whether this server may ask GitHub about new versions at all. Unset means
 * yes; whoever runs the server sets LIP_UPDATE_CHECK=false to forbid it.
 */
export function resolveUpdateCheck(env: Record<string, string | undefined>): boolean {
  const value = env[UPDATE_CHECK_ENV]?.trim();
  if (!value || value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${UPDATE_CHECK_ENV} must be true or false, not "${value}"`);
}

/** A released version as the owner may name it, such as "0.4.0". */
export const RELEASED_VERSION = /^\d+\.\d+\.\d+$/;

/** The last answer GitHub gave. */
export interface UpdateCheck {
  checked_at: string;
  latest_version: string;
  release_url: string;
}

/** Undefined when either version cannot be read, so nothing is claimed. */
export function isNewerVersion(latest: string, current: string): boolean | undefined {
  const next = VERSION.exec(latest);
  const mine = VERSION.exec(current);
  if (!next || !mine) return undefined;
  for (const index of [1, 2, 3]) {
    const difference = Number(next[index]) - Number(mine[index]);
    if (difference !== 0) return difference > 0;
  }
  return next[4] === undefined && mine[4] !== undefined;
}

function checkFailed(message: string): SettingsError {
  return new SettingsError(message, "update_check_failed", 502);
}

/**
 * Asks GitHub for the latest release. The address and headers are fixed, so
 * the request carries nothing about this install; GitHub sees only where it
 * came from and when, as with any request.
 */
export async function latestRelease(fetchImpl: typeof fetch, checkedAt: Date): Promise<UpdateCheck> {
  let response: Response;
  try {
    response = await fetchImpl(LATEST_RELEASE, {
      headers: { accept: "application/vnd.github+json", "user-agent": "openregulars-update-check" },
      redirect: "error",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    });
  } catch {
    throw checkFailed("OpenRegulars could not reach GitHub to check for updates. Check the server's internet connection and try again.");
  }
  if (!response.ok) {
    throw checkFailed("GitHub did not answer the update check. Try again in a few minutes.");
  }
  const release = await response.json().catch(() => undefined) as { tag_name?: unknown } | undefined;
  const version = typeof release?.tag_name === "string" ? RELEASE_TAG.exec(release.tag_name)?.[1] : undefined;
  if (!version) throw checkFailed("GitHub's answer about the latest release could not be read. Try again later.");
  // The link is built from the checked version, never taken from the answer.
  return { checked_at: checkedAt.toISOString(), latest_version: version, release_url: `${RELEASES}v${version}` };
}
