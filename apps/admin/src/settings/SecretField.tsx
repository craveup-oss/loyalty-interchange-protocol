import { useId, useState, type FormEvent } from "react";
import { messageOf } from "../admin-api.js";
import { SaveNote } from "./SaveNote.js";
import type { SaveState } from "./autosave.js";
import { useCanEdit } from "./page-context.js";
import { secretSummary } from "./secret-state.js";
import type { SecretState, SecretStorage } from "./types.js";

/**
 * Enters, replaces or removes one secret. The saved value never comes back
 * from the server, so the field shows a state and at most the last characters.
 */
export function SecretField({ label, hint, state, storage, onSave }: {
  label: string;
  hint?: string;
  state: SecretState;
  storage: SecretStorage;
  /** Text saves the secret, null removes it. */
  onSave: (value: string | null) => Promise<unknown>;
}) {
  const id = useId();
  const summary = secretSummary(state, storage);
  const [text, setText] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [saving, setSaving] = useState<SaveState>({ phase: "idle" });
  const canEdit = useCanEdit();
  const entering = canEdit && summary.canEnter && (!summary.saved || replacing);

  async function commit(value: string | null) {
    setSaving({ phase: "saving" });
    try {
      await onSave(value);
      setText("");
      setReplacing(false);
      setSaving({ phase: "saved" });
    } catch (cause) {
      setSaving({ phase: "failed", message: messageOf(cause, "Try again.") });
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (text.trim()) void commit(text);
  }

  return (
    <form className="settings-secret" onSubmit={submit}>
      <label htmlFor={id}>{label}</label>
      <p id={`${id}-state`}>{summary.line}</p>
      {entering ? (
        <div className="settings-secret-entry">
          <input
            aria-describedby={`${id}-state`}
            autoComplete="off"
            id={id}
            onChange={(event) => setText(event.target.value)}
            spellCheck={false}
            type="password"
            value={text}
          />
          <button className="home-primary" disabled={saving.phase === "saving" || !text.trim()} type="submit">Save</button>
          {replacing ? <button className="home-link" onClick={() => { setReplacing(false); setText(""); }} type="button">Cancel</button> : null}
        </div>
      ) : null}
      {canEdit && summary.saved && !replacing ? (
        <div className="settings-secret-entry">
          <button className="home-secondary" onClick={() => setReplacing(true)} type="button">Replace</button>
          <button className="home-link" disabled={saving.phase === "saving"} onClick={() => void commit(null)} type="button">Remove</button>
        </div>
      ) : null}
      {hint ? <small>{hint}</small> : null}
      <SaveNote state={saving} />
    </form>
  );
}
