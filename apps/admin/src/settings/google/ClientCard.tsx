import { useId, useState, type FormEvent } from "react";
import { messageOf } from "../../admin-api.js";
import { SettingsCard } from "../controls.js";
import { useCanEdit } from "../page-context.js";
import { SecretField } from "../SecretField.js";
import type { SectionProps } from "../types.js";
import { Copyable } from "./Copyable.js";
import type { GooglePrepared, Outcome } from "./google.js";

/**
 * The client ID has its own Save button. Saving by itself while someone is
 * still typing would end the connection halfway through.
 */
export function ClientIdField({ value, email, onSave }: {
  value: string | undefined;
  /** The connected address, which a different client ID disconnects. */
  email: string | undefined;
  onSave: (clientId: string) => Promise<void>;
}) {
  const id = useId();
  const canEdit = useCanEdit();
  const [changing, setChanging] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const entering = canEdit && (!value || changing);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await onSave(text.trim());
      setChanging(false);
      setText("");
    } catch (cause) {
      setError(messageOf(cause, "Try again."));
    } finally {
      setSaving(false);
    }
  }

  function stop() {
    setChanging(false);
    setText("");
    setError("");
  }

  return (
    <form className="settings-secret" onSubmit={(event) => void submit(event)}>
      {entering ? <label htmlFor={id}>Client ID</label> : <span className="settings-secret-name">Client ID</span>}
      <p className="google-wrap" id={`${id}-state`}>{value ?? "Not saved yet."}</p>
      {entering ? (
        <div className="settings-secret-entry">
          <input
            aria-describedby={`${id}-state ${id}-hint`}
            aria-invalid={error !== ""}
            autoComplete="off"
            id={id}
            onChange={(event) => setText(event.target.value)}
            spellCheck={false}
            type="text"
            value={text}
          />
          <button className="home-primary" disabled={saving || !text.trim()} type="submit">{saving ? "Saving…" : "Save"}</button>
          {changing ? <button className="home-link" onClick={stop} type="button">Cancel</button> : null}
        </div>
      ) : canEdit ? (
        <button aria-label="Change Client ID" className="home-secondary" onClick={() => setChanging(true)} type="button">Change</button>
      ) : null}
      {canEdit ? (
        <small id={`${id}-hint`}>
          {email
            ? `Saving a different client ID disconnects ${email}.`
            : "It ends in .apps.googleusercontent.com."}
        </small>
      ) : null}
      {error ? <p className="settings-save failed" role="alert">Could not save. {error}</p> : null}
    </form>
  );
}

export function ClientCard({ section, canEdit, secretStorage, save, run, prepared, clientId, email, onOutcome }: SectionProps & {
  prepared: GooglePrepared | undefined;
  clientId: string | undefined;
  email: string | undefined;
  onOutcome: (outcome: Outcome) => void;
}) {
  async function saveClientId(client_id: string) {
    const outcome = await run("save-client", { client_id }) as Outcome;
    // Only worth saying when something else changed with it.
    if (clientId && clientId !== client_id) onOutcome(outcome);
  }
  return (
    <SettingsCard title="Your Google client">
      {canEdit ? <p className="google-text">These two are saved with their own Save buttons.</p> : null}
      <ClientIdField email={email} onSave={saveClientId} value={clientId} />
      <SecretField
        hint="Google shows it once, when you create the client. It is stored encrypted and never shown again."
        label="Client secret"
        onSave={(client_secret) => save({ secrets: { client_secret } })}
        state={section.secrets["client_secret"] ?? { set: false }}
        storage={secretStorage}
      />
      {clientId && prepared?.address.ok ? (
        <div className="settings-secret">
          <span className="settings-secret-name">Redirect address</span>
          <p>This has to be listed at Google exactly like this, under Authorized redirect URIs.</p>
          <Copyable label="redirect address" value={prepared.address.uri} />
        </div>
      ) : null}
    </SettingsCard>
  );
}
