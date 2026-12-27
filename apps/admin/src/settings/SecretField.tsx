import { useId, useReducer, type Dispatch, type FormEvent } from "react";
import { messageOf } from "../admin-api.js";
import { SaveNote } from "./SaveNote.js";
import { useCanEdit } from "./page-context.js";
import {
  initialSecretField,
  secretFieldMode,
  secretFieldReducer,
  secretToSave,
  type SecretFieldAction,
  type SecretFieldState
} from "./secret-field.js";
import { secretSummary } from "./secret-state.js";
import type { SecretState, SecretStorage } from "./types.js";

function Entry({ id, field, dispatch }: { id: string; field: SecretFieldState; dispatch: Dispatch<SecretFieldAction> }) {
  return (
    <div className="settings-secret-entry">
      <input
        aria-describedby={`${id}-state`}
        autoComplete="off"
        id={id}
        onChange={(event) => dispatch({ type: "typed", text: event.target.value })}
        spellCheck={false}
        type="password"
        value={field.text}
      />
      <button className="home-primary" disabled={field.saving.phase === "saving" || !secretToSave(field.text)} type="submit">Save</button>
      {field.replacing ? <button className="home-link" onClick={() => dispatch({ type: "cancel" })} type="button">Cancel</button> : null}
    </div>
  );
}

/** Replace and Remove, each named with the secret so it makes sense out of context. */
function SavedActions({ id, label, busy, onReplace, onRemove }: {
  id: string;
  label: string;
  busy: boolean;
  onReplace: () => void;
  onRemove: () => void;
}) {
  return (
    <div aria-describedby={`${id}-state`} aria-labelledby={`${id}-label`} className="settings-secret-entry" role="group">
      <button aria-label={`Replace ${label}`} className="home-secondary" onClick={onReplace} type="button">Replace</button>
      <button aria-label={`Remove ${label}`} className="home-link" disabled={busy} onClick={onRemove} type="button">Remove</button>
    </div>
  );
}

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
  const [field, dispatch] = useReducer(secretFieldReducer, initialSecretField);
  const mode = secretFieldMode(summary, useCanEdit(), field.replacing);

  async function commit(value: string | null) {
    dispatch({ type: "saving" });
    try {
      await onSave(value);
      dispatch({ type: "saved" });
    } catch (cause) {
      dispatch({ type: "failed", message: messageOf(cause, "Try again.") });
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const value = secretToSave(field.text);
    if (value) void commit(value);
  }

  return (
    <form className="settings-secret" onSubmit={submit}>
      {mode === "enter"
        ? <label htmlFor={id}>{label}</label>
        : <span className="settings-secret-name" id={`${id}-label`}>{label}</span>}
      <p id={`${id}-state`}>{summary.line}</p>
      {mode === "enter" ? <Entry dispatch={dispatch} field={field} id={id} /> : null}
      {mode === "saved" ? (
        <SavedActions
          busy={field.saving.phase === "saving"}
          id={id}
          label={label}
          onRemove={() => void commit(null)}
          onReplace={() => dispatch({ type: "replace" })}
        />
      ) : null}
      {hint ? <small>{hint}</small> : null}
      <SaveNote state={field.saving} />
    </form>
  );
}
