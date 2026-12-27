import { SettingsError } from "./settings-section.js";

const RELEASES = "https://github.com/craveup-oss/openregulars/releases/tag/";
const LATEST_RELEASE = "https://api.github.com/repos/craveup-oss/openregulars/releases/latest";
const VERSION = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/;
/** From asking to the last byte of the answer. */
const CHECK_TIMEOUT_MS = 5_000;
/** GitHub's answer is about 10 KB. Nothing longer than this is read. */
const MAX_ANSWER_BYTES = 64 * 1024;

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

/** A released version as the owner may name it, such as "0.4.0". Each number has five digits at most. */
export const RELEASED_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const RELEASE_TAG = /^v?(\d{1,5}\.\d{1,5}\.\d{1,5})$/;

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

/** The answer as text, or undefined once it is longer than a release answer can be. */
async function readAnswer(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string | undefined> {
  const reader = body.getReader();
  const stop = (): void => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks).toString("utf8");
      bytes += value.byteLength;
      if (bytes > MAX_ANSWER_BYTES) return undefined;
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

function releasedVersion(answer: string | undefined): string | undefined {
  if (answer === undefined) return undefined;
  try {
    const tag = (JSON.parse(answer) as { tag_name?: unknown } | null)?.tag_name;
    return typeof tag === "string" ? RELEASE_TAG.exec(tag)?.[1] : undefined;
  } catch {
    return undefined;
  }
}

async function ask(fetchImpl: typeof fetch, signal: AbortSignal, checkedAt: Date): Promise<UpdateCheck> {
  let response: Response;
  try {
    response = await fetchImpl(LATEST_RELEASE, {
      headers: { accept: "application/vnd.github+json", "user-agent": "openregulars-update-check" },
      redirect: "error",
      signal
    });
  } catch {
    throw checkFailed("OpenRegulars could not reach GitHub to check for updates. Check the server's internet connection and try again.");
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw checkFailed("GitHub did not answer the update check. Try again in a few minutes.");
  }
  const version = releasedVersion(response.body ? await readAnswer(response.body, signal).catch(() => undefined) : undefined);
  if (!version) throw checkFailed("GitHub's answer about the latest release could not be read. Try again later.");
  // The link is built from the checked version, never taken from the answer.
  return { checked_at: checkedAt.toISOString(), latest_version: version, release_url: `${RELEASES}v${version}` };
}

/**
 * Asks GitHub for the latest release. The address and the headers OpenRegulars
 * sets are fixed, so the request carries nothing about this install; GitHub
 * sees only where it came from and when, as with any request. One deadline
 * covers the whole exchange, the answer's body included.
 */
export async function latestRelease(fetchImpl: typeof fetch, checkedAt: Date): Promise<UpdateCheck> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(checkFailed("GitHub took too long to answer the update check. Try again in a few minutes.")),
      CHECK_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([ask(fetchImpl, stop.signal, checkedAt), deadline]);
  } finally {
    clearTimeout(timer);
    // Ends a request or a body that is still arriving.
    stop.abort();
  }
}
