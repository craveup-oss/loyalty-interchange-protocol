import { useEffect, useRef, useState } from "react";
import { messageOf } from "../../admin-api.js";
import { SettingsCard } from "../controls.js";
import type { SectionProps } from "../types.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { pageAddress, type GoogleInfo, type Outcome } from "./google.js";
import { leaveForGoogle } from "./return.js";

const NAMES: Partial<Record<GoogleInfo["state"], string>> = { reconnect_needed: "Connect again" };

/** Leaves for Google's own page. The answer comes back to this section. */
function ConnectButton({ label, name, run, disabled, link }: {
  label: string;
  /** A fuller name where the label alone does not say what it does. */
  name?: string;
  run: SectionProps["run"];
  disabled: boolean;
  link?: boolean;
}) {
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState("");
  // The browser may show this page again as it was left, when the owner goes back from Google.
  useEffect(() => {
    const shown = () => setLeaving(false);
    window.addEventListener("pageshow", shown);
    return () => window.removeEventListener("pageshow", shown);
  }, []);

  async function connect() {
    setLeaving(true);
    setError("");
    try {
      const { url, binding } = await run("connect", { page: pageAddress() }) as { url: string; binding: string };
      leaveForGoogle(binding);
      window.location.assign(url);
    } catch (cause) {
      setError(messageOf(cause, "Google could not be opened. Try again."));
      setLeaving(false);
    }
  }

  return (
    <>
      <button aria-label={name} className={link ? "home-link" : "home-primary"} disabled={disabled || leaving} onClick={() => void connect()} type="button">
        {leaving ? "Opening Google…" : label}
      </button>
      {error ? <p className="settings-save failed" role="alert">{error}</p> : null}
    </>
  );
}

function DisconnectButton({ info, run, disabled, onOutcome }: {
  info: GoogleInfo;
  run: SectionProps["run"];
  disabled: boolean;
  onOutcome: (outcome: Outcome) => void;
}) {
  const opener = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const fresh = info.state === "unreadable";
  const who = info.email ?? "the mail account";

  async function disconnect() {
    setBusy(true);
    let outcome: Outcome;
    try {
      outcome = await run("disconnect", fresh ? { start_again: true } : {}) as Outcome;
    } catch (cause) {
      outcome = { ok: false, message: messageOf(cause, "Google could not be disconnected. Try again.") };
    }
    setBusy(false);
    setAsking(false);
    onOutcome(outcome);
  }

  return (
    <>
      <button className="home-secondary" disabled={disabled} onClick={() => setAsking(true)} ref={opener} type="button">{fresh ? "Start again" : "Disconnect"}</button>
      {asking ? (
        <ConfirmDialog
          busy={busy}
          busyLabel={fresh ? "Removing…" : "Disconnecting…"}
          confirm={fresh ? "Remove and start again" : "Disconnect"}
          onCancel={() => setAsking(false)}
          onConfirm={() => void disconnect()}
          opener={opener}
          title={fresh ? "Start again with Google?" : `Disconnect ${who}?`}
        >
          {fresh
            ? <p>The saved connection to {who} is removed from this server for good. If the earlier secret key can still be put back, choose Cancel and do that first.</p>
            : <p>OpenRegulars can no longer send from this address, and asks Google to end the access.</p>}
          <p>Your client ID, client secret and what you typed below stay. Emails already sent stay in your mailbox. You can connect again at any time.</p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}

function PermissionLine({ allowed, run, disabled }: { allowed: boolean; run: SectionProps["run"]; disabled: boolean }) {
  return (
    <ul aria-label="What Google allows" className="google-permissions">
      <li>
        <span aria-hidden="true" className={`settings-dot ${allowed ? "on" : "attention"}`} />
        <span>Send email from this address <small>{allowed ? "Allowed" : "Not allowed yet"}</small></span>
        {allowed ? null : <ConnectButton disabled={disabled} label="Allow" link name="Allow sending email from this address" run={run} />}
      </li>
    </ul>
  );
}

const SENTENCES: Record<Exclude<GoogleInfo["state"], "connected" | "not_set_up">, string> = {
  ready_to_connect: "Next, Google asks which account to use and whether OpenRegulars may send email from it. Afterwards you come back here.",
  reconnect_needed: "Google no longer accepts the saved access, so nothing can be sent. Connect the same account again to go on.",
  client_secret_needed: "The client secret is missing, so this connection will stop working. Save the secret again below.",
  unreadable: "OpenRegulars cannot read its saved connection, because this server's secret key has changed. Put the earlier key back on the server. If it is lost, choose Start again."
};

export function ConnectionCard({ info, blocked, canEdit, run, onOutcome }: SectionProps & {
  info: GoogleInfo;
  /** Connect would be refused: the reason is shown above this card. */
  blocked: boolean;
  onOutcome: (outcome: Outcome) => void;
}) {
  const { state, email } = info;
  if (state === "not_set_up") return null;
  const connected = state === "connected";
  const canConnect = state === "ready_to_connect" || state === "reconnect_needed";
  return (
    <SettingsCard title="Mail account">
      <p className="google-account">
        <span aria-hidden="true" className={`settings-dot ${connected ? "on" : email ? "attention" : "off"}`} />
        <span className="google-wrap">{connected ? `Connected as ${email}` : email ?? "No account connected"}</span>
      </p>
      {connected ? <PermissionLine allowed={info.send_allowed} disabled={!canEdit || blocked} run={run} /> : <p className="google-text">{SENTENCES[state]}</p>}
      <div className="google-buttons">
        {canConnect ? <ConnectButton disabled={!canEdit || blocked} label={NAMES[state] ?? "Connect"} name={`${NAMES[state] ?? "Connect"} to Google`} run={run} /> : null}
        {email || state === "unreadable" ? <DisconnectButton disabled={!canEdit} info={info} onOutcome={onOutcome} run={run} /> : null}
      </div>
    </SettingsCard>
  );
}
