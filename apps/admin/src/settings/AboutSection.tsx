import { useState } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";
import { messageOf } from "../admin-api.js";
import { adminPath } from "../admin-path.js";
import { formatNumber } from "../format.js";
import {
  SETUP_GUIDE_URL,
  databaseLine,
  secretKeyLine,
  signInLine,
  telemetryLine,
  updateSentence,
  type AboutInfo
} from "./about.js";
import type { SectionProps } from "./types.js";

function serverAddress(): string {
  return `${window.location.origin}${adminPath("/admin").replace(/\/admin$/, "")}`;
}

export function AboutSection({ section, secretStorage, snapshot, bootstrap, run }: SectionProps) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const info = (section.info ?? {}) as AboutInfo;
  const version = info.version ?? "unknown";
  const guests = snapshot.members.length;
  const otherKeys = snapshot.access_control?.api_keys.filter(({ active }) => active).length ?? 0;

  // Asks GitHub only from this click, never while the page loads.
  async function checkForUpdates() {
    setChecking(true);
    setError("");
    try {
      await run("check-updates");
    } catch (cause) {
      setError(messageOf(cause, "The check did not work. Try again."));
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="settings-about">
      <dl className="settings-facts">
        <div>
          <dt>Version</dt>
          <dd>
            <strong>{version === "unknown" ? "OpenRegulars (version unknown)" : `OpenRegulars ${version}`}</strong>
            <p role="status">{updateSentence(version, info.update, new Date())}</p>
            {info.update?.newer ? (
              <a href={info.update.release_url} rel="noreferrer" target="_blank">
                See what is new in {info.update.latest_version}<ExternalLink aria-hidden="true" size={14} />
              </a>
            ) : null}
            {error ? <p className="settings-save failed" role="alert">{error}</p> : null}
            <button className="home-secondary" disabled={checking} onClick={() => void checkForUpdates()} type="button">
              <RefreshCw aria-hidden="true" className={checking ? "spin" : ""} size={16} />
              {checking ? "Checking…" : "Check for updates"}
            </button>
            <small>Asks GitHub for the latest release. Nothing about your restaurant or this server is sent.</small>
          </dd>
        </div>
        <div><dt>Server address</dt><dd>{serverAddress()}</dd></div>
        <div><dt>Database</dt><dd>{databaseLine(info.database)}</dd></div>
        <div><dt>Guests</dt><dd>{guests === 1 ? "1 guest" : `${formatNumber(guests)} guests`}</dd></div>
        <div><dt>Sign-in</dt><dd>{signInLine(bootstrap?.auth.default_local_key, otherKeys)}</dd></div>
        <div><dt>Usage reports</dt><dd>{telemetryLine(info.telemetry)}</dd></div>
        <div><dt>Saved passwords and keys</dt><dd>{secretKeyLine(secretStorage)}</dd></div>
      </dl>
      <a className="home-link" href={SETUP_GUIDE_URL} rel="noreferrer" target="_blank">
        Read the setup guide<ExternalLink aria-hidden="true" size={14} />
      </a>
    </div>
  );
}
