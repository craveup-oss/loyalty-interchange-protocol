import { useCallback, useState } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";
import { messageOf } from "../admin-api.js";
import { adminPath } from "../admin-path.js";
import { formatNumber } from "../format.js";
import {
  AI_SECTION_ID,
  SETUP_GUIDE_URL,
  UPDATE_CHECKS_OFF_NOTE,
  databaseLine,
  firstCheckWaits,
  secretKeyLine,
  signInLine,
  telemetryLine,
  updateSentence,
  usageReportsNote,
  type AboutInfo,
  type AboutValues
} from "./about.js";
import { SaveNote } from "./SaveNote.js";
import { useAutosave } from "./autosave.js";
import { SettingsCard, SideCard, SwitchRow } from "./controls.js";
import type { SectionProps } from "./types.js";

function serverAddress(): string {
  return `${window.location.origin}${adminPath("/admin").replace(/\/admin$/, "")}`;
}

export function AboutSection({ section, settings, snapshot, bootstrap, canEdit, save, run }: SectionProps) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const info = (section.info ?? {}) as AboutInfo;
  const values = section.values as AboutValues;
  const version = info.version ?? "unknown";
  const guests = snapshot.members.length;
  const otherKeys = snapshot.access_control?.api_keys.filter(({ active }) => active).length ?? 0;
  const ai = settings.sections[AI_SECTION_ID];
  const checksOff = info.update_checks_off === true;
  const daily = useAutosave<{ check_daily: boolean }>(
    { check_daily: values.check_daily !== false },
    useCallback((patch) => save({ values: patch }), [save])
  );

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
    <>
      <SettingsCard title="This server">
        <dl className="settings-facts">
          <div><dt>Version</dt><dd>{version === "unknown" ? "OpenRegulars (version unknown)" : `OpenRegulars ${version}`}</dd></div>
          <div><dt>Server address</dt><dd>{serverAddress()}</dd></div>
          <div><dt>Database</dt><dd>{databaseLine(info.database)}</dd></div>
          <div><dt>Sign-in</dt><dd>{signInLine(bootstrap?.auth.default_local_key, otherKeys)}</dd></div>
          {ai ? <div><dt>AI provider</dt><dd>{ai.status.main}</dd></div> : null}
          <div><dt>Guests</dt><dd>{guests === 1 ? "1 guest" : `${formatNumber(guests)} guests`}</dd></div>
        </dl>
        <a className="settings-out" href={SETUP_GUIDE_URL} rel="noreferrer" target="_blank">
          Read the setup guide<ExternalLink aria-hidden="true" size={14} />
        </a>
      </SettingsCard>

      <SettingsCard title="Updates">
        <p className="settings-update" role="status">
          {checksOff ? "Update checks are switched off on this server." : updateSentence(version, info.update, new Date())}
        </p>
        {info.update?.newer ? (
          <a className="settings-out" href={info.update.release_url} rel="noreferrer" target="_blank">
            See what is new in {info.update.latest_version}<ExternalLink aria-hidden="true" size={14} />
          </a>
        ) : null}
        <SwitchRow
          checked={!checksOff && daily.draft.check_daily}
          disabled={checksOff}
          name="Check for updates daily"
          {...(checksOff ? { note: UPDATE_CHECKS_OFF_NOTE } : {})}
          onChange={(checked) => void daily.change({ check_daily: checked })}
          sentence={
            <>
              Once on each day OpenRegulars is used, this server asks GitHub for the latest release. It sends nothing about you, your guests or this server.
              {firstCheckWaits({ ...values, ...daily.draft }, new Date(), checksOff)
                ? " The first check waits until a day after Settings was first opened, so you can switch this off before it ever runs."
                : ""}
            </>
          }
        />
        <SaveNote state={daily.state} />
        <div className="settings-action">
          <button className="home-secondary" disabled={checking || !canEdit || checksOff} onClick={() => void checkForUpdates()} type="button">
            <RefreshCw aria-hidden="true" className={checking ? "spin" : ""} size={16} />
            {checking ? "Checking…" : "Check for updates"}
          </button>
          <p>Asks GitHub now. It is the same request the daily check makes.</p>
        </div>
        {error ? <p className="settings-save failed" role="alert">{error}</p> : null}
      </SettingsCard>

      <SettingsCard title="Usage reports">
        <SwitchRow
          checked={info.telemetry?.enabled === true}
          disabled
          name="Send anonymous usage reports"
          note={usageReportsNote(info.telemetry)}
          sentence={telemetryLine(info.telemetry)}
        />
      </SettingsCard>
    </>
  );
}

export function AboutSide({ secretStorage }: SectionProps) {
  return (
    <SideCard title="Saved passwords and keys">
      <p>{secretKeyLine(secretStorage)}</p>
      <p>They are stored encrypted and never shown again once saved.</p>
    </SideCard>
  );
}
