import { useCallback, useState } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";
import { messageOf } from "../admin-api.js";
import { adminPath } from "../admin-path.js";
import { formatNumber } from "../format.js";
import {
  AI_SECTION_ID,
  SETUP_GUIDE_URL,
  UPDATE_CHECKS_OFF_NOTE,
  dailyCheckSentence,
  databaseLine,
  firstCheckWaits,
  secretKeyLine,
  signInLine,
  telemetryLine,
  updateSentence,
  usageReportsNote,
  versionName,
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

function ServerCard({ section, settings, snapshot, bootstrap }: SectionProps) {
  const info = (section.info ?? {}) as AboutInfo;
  const guests = snapshot.members.length;
  const otherKeys = snapshot.access_control?.api_keys.filter(({ active }) => active).length ?? 0;
  const ai = settings.sections[AI_SECTION_ID];
  return (
    <SettingsCard title="This server">
      <dl className="settings-facts">
        <div><dt>Version</dt><dd>{versionName(info.version)}</dd></div>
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
  );
}

function CheckNow({ run, disabled }: { run: SectionProps["run"]; disabled: boolean }) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");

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
      <div className="settings-action">
        <button className="home-secondary" disabled={checking || disabled} onClick={() => void checkForUpdates()} type="button">
          <RefreshCw aria-hidden="true" className={checking ? "spin" : ""} size={16} />
          {checking ? "Checking…" : "Check for updates"}
        </button>
        <p>Asks GitHub now. It is the same request the daily check makes.</p>
      </div>
      {error ? <p className="settings-save failed" role="alert">{error}</p> : null}
    </>
  );
}

function UpdatesCard({ section, canEdit, save, run }: SectionProps) {
  const info = (section.info ?? {}) as AboutInfo;
  const values = section.values as AboutValues;
  const checksOff = info.update_checks_off === true;
  const daily = useAutosave<{ check_daily: boolean }>(
    { check_daily: values.check_daily !== false },
    useCallback((patch) => save({ values: patch }), [save])
  );
  return (
    <SettingsCard title="Updates">
      <p className="settings-update" role="status">
        {checksOff ? "Update checks are switched off on this server." : updateSentence(info.version ?? "unknown", info.update, new Date())}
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
        sentence={dailyCheckSentence(firstCheckWaits({ ...values, ...daily.draft }, new Date(), checksOff))}
      />
      <SaveNote state={daily.state} />
      <CheckNow disabled={!canEdit || checksOff} run={run} />
    </SettingsCard>
  );
}

function UsageCard({ section }: SectionProps) {
  const { telemetry } = (section.info ?? {}) as AboutInfo;
  return (
    <SettingsCard title="Usage reports">
      <SwitchRow
        checked={telemetry?.enabled === true}
        disabled
        name="Send anonymous usage reports"
        note={usageReportsNote(telemetry)}
        sentence={telemetryLine(telemetry)}
      />
    </SettingsCard>
  );
}

export function AboutSection(props: SectionProps) {
  return (
    <>
      <ServerCard {...props} />
      <UpdatesCard {...props} />
      <UsageCard {...props} />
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
