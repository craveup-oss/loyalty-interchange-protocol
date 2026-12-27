import { useContext, useEffect, useId, useReducer, useRef, type FormEvent } from "react";
import { messageOf } from "../../admin-api.js";
import { SaveNote } from "../SaveNote.js";
import { initialSecretField, secretFieldReducer, secretToSave } from "../secret-field.js";
import type { KeyState } from "./ai.js";
import { AiSaves } from "./saves.js";

/**
 * The API key. Leaving the field or pressing Enter saves it; while replacing, Escape or
 * "Keep the old key" goes back. The saved key never comes back from the server.
 */
export function KeyField({ state, onSave }: { state: KeyState; onSave: (value: string | null) => Promise<unknown> }) {
  const id = useId();
  const queue = useContext(AiSaves);
  const [field, dispatch] = useReducer(secretFieldReducer, initialSecretField);
  const input = useRef<HTMLInputElement>(null);
  const replace = useRef<HTMLButtonElement>(null);
  const sending = useRef<string>();
  const entering = state.mode === "enter" || (state.mode === "saved" && field.replacing);

  async function commit(value: string | null) {
    if (value !== null && sending.current === value) return;
    sending.current = value ?? undefined;
    dispatch({ type: "saving" });
    try {
      await onSave(value);
      dispatch({ type: "saved" });
    } catch (cause) {
      dispatch({ type: "failed", message: messageOf(cause, "Try again.") });
    } finally {
      sending.current = undefined;
    }
  }

  const typed = useRef(field.text);
  typed.current = entering ? field.text : "";
  const failed = useRef(false);
  failed.current = field.saving.phase === "failed";
  useEffect(() => queue.register({
    late: true,
    flush: () => {
      const value = secretToSave(typed.current);
      if (value) void commit(value);
    },
    blocked: () => (failed.current && secretToSave(typed.current) ? "The API key in the field is not saved." : undefined)
  }), [queue]);

  // Focus follows the owner into the empty field, and back to Replace when they are done.
  const wasReplacing = useRef(false);
  useEffect(() => {
    if (field.replacing && !wasReplacing.current) input.current?.focus();
    if (!field.replacing && wasReplacing.current) replace.current?.focus();
    wasReplacing.current = field.replacing;
  }, [field.replacing]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const value = secretToSave(field.text);
    if (value) void commit(value);
  }

  return (
    <form className="settings-secret" onSubmit={submit}>
      {entering
        ? <label htmlFor={id}>API key</label>
        : <span className="settings-secret-name" id={`${id}-label`}>API key</span>}
      <p id={`${id}-state`}>{field.replacing && state.mode === "saved" ? "Type the new key. The old one stays until the new one is saved." : state.line}</p>
      {entering ? (
        <div className="settings-secret-entry">
          <input
            aria-describedby={`${id}-state`}
            autoComplete="off"
            id={id}
            onBlur={() => { const value = secretToSave(field.text); if (value) void commit(value); }}
            onChange={(event) => dispatch({ type: "typed", text: event.target.value })}
            onKeyDown={(event) => { if (event.key === "Escape" && field.replacing) dispatch({ type: "cancel" }); }}
            ref={input}
            spellCheck={false}
            type="password"
            value={field.text}
          />
          {field.replacing ? (
            <button
              className="home-link"
              onClick={() => dispatch({ type: "cancel" })}
              // Keeps the field from losing focus first, which would save what was typed.
              onMouseDown={(event) => event.preventDefault()}
              type="button"
            >
              Keep the old key
            </button>
          ) : null}
        </div>
      ) : null}
      {state.mode === "saved" && !field.replacing ? (
        <div aria-describedby={`${id}-state`} aria-labelledby={`${id}-label`} className="settings-secret-entry" role="group">
          <button aria-label="Replace API key" className="home-secondary" onClick={() => dispatch({ type: "replace" })} ref={replace} type="button">Replace</button>
          <button aria-label="Remove API key" className="home-link" disabled={field.saving.phase === "saving"} onClick={() => void commit(null)} type="button">Remove</button>
        </div>
      ) : null}
      {entering ? <small>Press Enter or leave the field to save.{field.replacing ? " Escape keeps the old key." : ""}</small> : null}
      <SaveNote state={field.saving} />
    </form>
  );
}
