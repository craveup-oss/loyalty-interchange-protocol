import { useContext, useEffect, useId, useReducer, useRef, type FormEvent } from "react";
import { messageOf } from "../../admin-api.js";
import { useHeldText } from "../page-context.js";
import { SaveNote } from "../SaveNote.js";
import { initialSecretField, secretFieldReducer, secretToSave } from "../secret-field.js";
import { keyIsHeld, type KeyState } from "./ai.js";
import { AiDestinations, AiSaves, KEY_CLEARED_BY_SERVICE, keyStep, type Destination } from "./saves.js";

/**
 * The API key. Leaving the field or pressing Enter saves it; while replacing, Escape or
 * "Keep the old key" goes back. The saved key never comes back from the server. Typed text
 * belongs to the service and address on screen when typing began: when either changes, for
 * any reason, the text is cleared and `onNote` is told why.
 */
export function KeyField({ state, note, onNote, onSave }: {
  state: KeyState;
  /** Why typed text was cleared, kept by the caller so it outlives this field. */
  note: string;
  onNote: (note: string) => void;
  /** `enteredFor` is the provider and address on screen when the key was typed. */
  onSave: (value: string | null, enteredFor: Destination) => Promise<unknown>;
}) {
  const id = useId();
  const queue = useContext(AiSaves);
  const destinations = useContext(AiDestinations);
  /** What was on screen when typing began. */
  const typedFor = useRef<Destination>();
  const [field, dispatch] = useReducer(secretFieldReducer, initialSecretField);
  const input = useRef<HTMLInputElement>(null);
  const replace = useRef<HTMLButtonElement>(null);
  const sending = useRef<string>();
  const entering = state.mode === "enter" || (state.mode === "saved" && field.replacing);
  const typed = useRef(field.text);
  typed.current = entering ? field.text : "";
  const told = useRef(onNote);
  told.current = onNote;

  useHeldText(keyIsHeld({ text: field.text, entering, phase: field.saving.phase }));

  async function commit(value: string | null, enteredFor: Destination) {
    if (value !== null && sending.current === value) return;
    sending.current = value ?? undefined;
    dispatch({ type: "saving" });
    try {
      await onSave(value, enteredFor);
      typedFor.current = undefined;
      dispatch({ type: "saved" });
    } catch (cause) {
      dispatch({ type: "failed", message: messageOf(cause, "Try again.") });
    } finally {
      sending.current = undefined;
    }
  }

  /** The one way typed text leaves this field: sent for what it was typed for, or cleared. */
  function step(send: boolean) {
    const next = keyStep(typedFor.current, typed.current, destinations.onScreen());
    if (next.do === "clear") {
      typedFor.current = undefined;
      typed.current = "";
      dispatch({ type: "typed", text: "" });
      told.current(next.note);
    } else if (next.do === "send" && send) void commit(next.value, next.for);
  }
  const latestStep = useRef(step);
  latestStep.current = step;

  const failed = useRef(false);
  failed.current = field.saving.phase === "failed";
  useEffect(() => queue.register({
    late: true,
    flush: () => latestStep.current(true),
    blocked: () => secretToSave(typed.current) && failed.current ? "The API key in the field is not saved. Save it or clear the field first." : undefined
  }), [queue]);
  useEffect(() => destinations.subscribe(() => latestStep.current(false)), [destinations]);
  // Another service takes this field's place: what was typed for this one goes with it.
  useEffect(() => () => {
    if (secretToSave(typed.current)) told.current(KEY_CLEARED_BY_SERVICE);
  }, []);

  // Focus follows the owner into the empty field, and back to Replace when they are done.
  const wasReplacing = useRef(false);
  useEffect(() => {
    if (field.replacing && !wasReplacing.current) input.current?.focus();
    if (!field.replacing && wasReplacing.current) replace.current?.focus();
    wasReplacing.current = field.replacing;
  }, [field.replacing]);

  function submit(event: FormEvent) {
    event.preventDefault();
    step(true);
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
            onBlur={() => step(true)}
            onChange={(event) => {
              // Typing begins for what is on screen now, and stays for that until the field is empty again.
              if (secretToSave(field.text) === undefined || typedFor.current === undefined) typedFor.current = destinations.onScreen();
              if (note) onNote("");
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
      {note ? <p className="ai-dropped" role="status">{note}</p> : null}
      <SaveNote state={field.saving} />
    </form>
  );
}
