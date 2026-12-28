import { useContext, useEffect, useId, useReducer, useRef, useState, type FormEvent } from "react";
import { messageOf } from "../../admin-api.js";
import { SaveNote } from "../SaveNote.js";
import { initialSecretField, secretFieldReducer, secretToSave } from "../secret-field.js";
import type { KeyState } from "./ai.js";
import { AiDestinations, AiSaves, mayAutoSubmitKey, type Destination } from "./saves.js";

/**
 * The API key. Leaving the field or pressing Enter saves it; while replacing, Escape or
 * "Keep the old key" goes back. The saved key never comes back from the server.
 */
const HELD = "The service or address changed after this key was typed. Press Enter to save the key for what is on screen now, or clear the field.";

export function KeyField({ state, onSave }: {
  state: KeyState;
  /** `enteredFor` is the provider and address on screen when the key was entered. */
  onSave: (value: string | null, enteredFor: Destination) => Promise<unknown>;
}) {
  const id = useId();
  const queue = useContext(AiSaves);
  const destinations = useContext(AiDestinations);
  /** What was on screen when the text in the field was last typed. */
  const typedFor = useRef<Destination>();
  const [held, setHeld] = useState(false);
  const [field, dispatch] = useReducer(secretFieldReducer, initialSecretField);
  const input = useRef<HTMLInputElement>(null);
  const replace = useRef<HTMLButtonElement>(null);
  const sending = useRef<string>();
  const entering = state.mode === "enter" || (state.mode === "saved" && field.replacing);

  async function commit(value: string | null, enteredFor: Destination) {
    if (value !== null && sending.current === value) return;
    sending.current = value ?? undefined;
    setHeld(false);
    dispatch({ type: "saving" });
    try {
      await onSave(value, enteredFor);
      dispatch({ type: "saved" });
    } catch (cause) {
      dispatch({ type: "failed", message: messageOf(cause, "Try again.") });
    } finally {
      sending.current = undefined;
    }
  }

  /** Leaving the field saves the key only for what it was typed for. Anything else waits for the owner. */
  function leave(text: string) {
    const value = secretToSave(text);
    if (!value || sending.current === value) return;
    if (mayAutoSubmitKey(typedFor.current, destinations.onScreen())) void commit(value, typedFor.current!);
    else setHeld(true);
  }

  const typed = useRef(field.text);
  typed.current = entering ? field.text : "";
  const failed = useRef(false);
  failed.current = field.saving.phase === "failed";
  useEffect(() => queue.register({
    late: true,
    flush: () => leave(typed.current),
    blocked: () => secretToSave(typed.current) && (failed.current || !mayAutoSubmitKey(typedFor.current, destinations.onScreen()))
      ? "The API key in the field is not saved. Save it or clear the field first."
      : undefined
  }), [queue, destinations]);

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
    // Enter is the owner saying: for what is on screen now.
    if (value) void commit(value, destinations.onScreen());
  }

  return (
    <form className="settings-secret ai-key" onSubmit={submit}>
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
            onBlur={() => leave(field.text)}
            onChange={(event) => {
              typedFor.current = destinations.onScreen();
              setHeld(false);
              dispatch({ type: "typed", text: event.target.value });
            }}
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
          <button aria-label="Remove API key" className="home-link" disabled={field.saving.phase === "saving"} onClick={() => void commit(null, destinations.onScreen())} type="button">Remove</button>
        </div>
      ) : null}
      {entering ? <small>Press Enter or leave the field to save.{field.replacing ? " Escape keeps the old key." : ""}</small> : null}
      {held && entering ? <p className="settings-save failed" role="alert">{HELD}</p> : null}
      <SaveNote state={field.saving} />
    </form>
  );
}
