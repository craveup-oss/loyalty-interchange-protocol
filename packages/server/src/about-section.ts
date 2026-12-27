import { statSync } from "node:fs";
import { SettingsError, settingsSection, type RegisteredSettingsSection } from "./settings.js";
import type { TelemetryStatus } from "./telemetry.js";

const RELEASES = "https://github.com/craveup-oss/openregulars/releases/tag/";
const LATEST_RELEASE = "https://api.github.com/repos/craveup-oss/openregulars/releases/latest";
const RELEASE_TAG = /^v?(\d+\.\d+\.\d+)$/;
const VERSION = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/;
const CHECK_TIMEOUT_MS = 5_000;
const RECHECK_AFTER_MS = 60_000;

export interface UpdateCheck {
  checked_at: string;
  latest_version: string;
  release_url: string;
}

export interface AboutSettings {
  /** The last check that got an answer. Only "Check for updates" writes it. */
  update_check?: UpdateCheck;
}

export interface AboutSectionOptions {
  version: string;
  storage: { driver: string; persistent: boolean };
  databaseBytes?: () => Promise<number | undefined>;
  telemetry: () => TelemetryStatus;
  fetchImpl?: typeof fetch;
  now?: () => Date;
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

/** Bytes on disk for a SQLite database, including its write-ahead log. */
export function sqliteDatabaseBytes(path: string): number | undefined {
  if (path === ":memory:") return undefined;
  try {
    const log = statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    return statSync(path).size + log;
  } catch {
    return undefined;
  }
}

function checkFailed(message: string): SettingsError {
  return new SettingsError(message, "update_check_failed", 502);
}

async function latestRelease(fetchImpl: typeof fetch): Promise<string> {
  let response: Response;
  try {
    // A fixed address and fixed headers: nothing about this install is sent.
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
  return version;
}

/** Settings > About: what is installed, and an update check that runs only on request. */
export function aboutSection(options: AboutSectionOptions): RegisteredSettingsSection {
  const now = options.now ?? (() => new Date());
  const name = options.version === "unknown"
    ? "OpenRegulars (version unknown)"
    : `OpenRegulars ${options.version}`;
  return settingsSection<AboutSettings>({
    id: "about",
    defaults: () => ({}),
    validate() {
      throw new SettingsError("There is nothing to change in About.");
    },
    facts({ values }) {
      const check = values.update_check;
      if (!check) return { on: true, main: name, quiet: "Not checked for updates yet" };
      const newer = isNewerVersion(check.latest_version, options.version);
      if (newer === undefined) {
        return { on: true, main: name, quiet: `The latest release is ${check.latest_version}` };
      }
      return newer
        ? { on: true, main: name, notice: `Version ${check.latest_version} is available` }
        : { on: true, main: name, quiet: "Up to date when last checked" };
    },
    async info({ values }) {
      const bytes = await options.databaseBytes?.().catch(() => undefined);
      const check = values.update_check;
      const newer = check ? isNewerVersion(check.latest_version, options.version) : undefined;
      return {
        version: options.version,
        database: { ...options.storage, ...(bytes === undefined ? {} : { size_bytes: bytes }) },
        telemetry: options.telemetry(),
        ...(check ? { update: { ...check, ...(newer === undefined ? {} : { newer }) } } : {})
      };
    },
    actions: {
      "check-updates": async ({ values, save }) => {
        const last = values.update_check ? Date.parse(values.update_check.checked_at) : undefined;
        if (last !== undefined && now().getTime() - last < RECHECK_AFTER_MS) return { checked: false };
        const version = await latestRelease(options.fetchImpl ?? fetch);
        await save({
          update_check: {
            checked_at: now().toISOString(),
            latest_version: version,
            release_url: `${RELEASES}v${version}`
          }
        });
        return { checked: true };
      }
    }
  });
}
