import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import type { SaveState } from "../autosave.js";
import { useHeldText } from "../page-context.js";
import { SaveNote } from "../SaveNote.js";
import { keyIsHeld, type KeyState } from "./ai.js";
import { createKeyEntry, emptyKeyEntry } from "./key-entry.js";
import { AiDestinations, AiSaves, unsavedKeyField, type Destination } from "./saves.js";

/**
 * The API key, saved only by its own Save button or Enter in the field: never by leaving the
 * field or by another button. The saved key never comes back from the server. What happens
 * to typed text is in key-entry.ts; why it was cleared is kept by the caller, which
 * outlives this field.
 */
export function KeyField({ state, note, onNote, onSave }: {
  state: KeyState;
  note: string;
  onNote: (note: string) => void;
  /** `enteredFor` is the provider and address on screen when typing began. */
  onSave: (value: string | null, enteredFor: Destination) => Promise<unknown>;
}) {
  const id = useId();
  const queue = useContext(AiSaves);
  const destinations = useContext(AiDestinations);
  const [field, setField] = useState(emptyKeyEntry);
  const live = useRef({ onSave, onNote });
  live.current = { onSave, onNote };
  const entry = useMemo(() => createKeyEntry({
    onScreen: destinations.onScreen,
    save: (value, enteredFor) => live.current.onSave(value, enteredFor),
    show: setField,
    note: (text) => live.current.onNote(text)
  }), [destinations]);
  const entering = state.mode === "enter" || (state.mode === "saved" && field.replacing);

  useHeldText(keyIsHeld({ text: field.text, entering }));
  useEffect(() => queue.register(unsavedKeyField(entry.text)), [queue, entry]);
  useEffect(() => destinations.subscribe(entry.screenChanged), [destinations, entry]);
  useEffect(() => entry.gone, [entry]);

  // Focus follows the owner into the empty field, and back to Replace when they are done.
  const input = useRef<HTMLInputElement>(null);
  const replace = useRef<HTMLButtonElement>(null);
  const wasReplacing = useRef(false);
  useEffect(() => {
    if (field.replacing && !wasReplacing.current) input.current?.focus();
    if (!field.replacing && wasReplacing.current) replace.current?.focus();
    wasReplacing.current = field.replacing;
  }, [field.replacing]);

  const saving: SaveState = field.saving ? { phase: "saving" } : field.failure ? { phase: "failed", message: field.failure } : field.saved ? { phase: "saved" } : { phase: "idle" };
  return (
    <form className="settings-secret ai-key" onSubmit={(event) => { event.preventDefault(); void entry.submit(); }}>
      {entering
        ? <label htmlFor={id}>API key</label>
        : <span className="settings-secret-name" id={`${id}-label`}>API key</span>}
      <p id={`${id}-state`}>{field.replacing && state.mode === "saved" ? "Type the new key. The old one stays until the new one is saved." : state.line}</p>
      {entering ? (
        <div className="settings-secret-entry">
          <input
            aria-describedby={`${id}-state ${id}-how`}
            autoComplete="off"
            id={id}
            onChange={(event) => entry.type(event.target.value)}
            // Not disabled: it keeps focus and stays readable to assistive technology while its save runs.
            readOnly={field.saving}
            ref={input}
            spellCheck={false}
            type="password"
            value={field.text}
          />
          <button className="home-primary" disabled={field.saving || field.text.trim() === ""} type="submit">{field.saving ? "Saving…" : "Save"}</button>
          {field.replacing ? <button className="home-link" disabled={field.saving} onClick={entry.cancel} type="button">Cancel</button> : null}
        </div>
      ) : null}
      {state.mode === "saved" && !field.replacing ? (
        <div aria-describedby={`${id}-state`} aria-labelledby={`${id}-label`} className="settings-secret-entry" role="group">
          <button aria-label="Replace API key" className="home-secondary" onClick={entry.replace} ref={replace} type="button">Replace</button>
          <button aria-label="Remove API key" className="home-link" disabled={field.saving} onClick={() => void entry.remove()} type="button">Remove</button>
        </div>
      ) : null}
      {entering ? <small id={`${id}-how`}>The key has its own Save button. Nothing else on this page saves it.</small> : null}
      {note ? <p className="ai-dropped" role="status">{note}</p> : null}
      <SaveNote state={saving} />
    </form>
  );
}
