import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SaveState } from "../autosave.js";
import { SettingsTyping } from "../page-context.js";
import { heldText } from "../page-save.js";
import { SaveNote } from "../SaveNote.js";
import { keyIsHeld, type KeyState } from "./ai.js";
import { createKeyEntry, emptyKeyEntry, keyInputProps, keyInputShown, wireKeyEntry } from "./key-entry.js";
import { AiDestinations, AiSaves, type Destination } from "./saves.js";

/**
 * The API key, saved only by its own Save button or Enter in the field: never by leaving the
 * field or by another button. The saved key never comes back from the server. What happens
 * to typed text, and how the field is tied to the rest of the page, is in key-entry.ts; why
 * text was cleared is kept by the caller, which outlives this field.
 */
export function KeyField({ state, note, onNote, onHeld, onSave }: {
  state: KeyState;
  note: string;
  onNote: (note: string) => void;
  /** Told whether unsaved text is in the field. */
  onHeld: (holding: boolean) => void;
  /** `enteredFor` is the provider and address on screen when typing began. */
  onSave: (value: string | null, enteredFor: Destination) => Promise<unknown>;
}) {
  const id = useId();
  const queue = useContext(AiSaves);
  const destinations = useContext(AiDestinations);
  const [field, setField] = useState(emptyKeyEntry);
  const report = useContext(SettingsTyping);
  const live = useRef({ onSave, onNote, onHeld, report });
  live.current = { onSave, onNote, onHeld, report };
  const entry = useMemo(() => {
    // The page's "Not everything is saved" label.
    const label = heldText((step) => live.current.report(step));
    return createKeyEntry({
      onScreen: destinations.onScreen,
      save: (value, enteredFor) => live.current.onSave(value, enteredFor),
      show: setField,
      note: (text) => live.current.onNote(text),
      held(holding) {
        label(holding);
        live.current.onHeld(holding);
      }
    });
  }, [destinations]);
  const entering = keyInputShown(state.mode, field);
  /** A key was saved underneath the text, by another session or by a save whose answer was lost. */
  const savedUnderneath = entering && state.mode !== "enter" && !field.replacing;

  useEffect(() => wireKeyEntry(entry, queue, destinations), [entry, queue, destinations]);

  // After the owner used a control here, focus stays in the field: on the input, or on Replace
  // when there is none, whenever the control that had it is taken away.
  const form = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const replace = useRef<HTMLButtonElement>(null);
  const acted = useRef(false);
  const busy = useRef(false);
  busy.current = field.saving;
  const act = (what: () => unknown) => () => {
    acted.current = true;
    void what();
  };
  useLayoutEffect(() => {
    if (!acted.current || field.saving) return;
    const focused = document.activeElement;
    if (!focused || focused === document.body) (input.current ?? replace.current)?.focus();
    else if (!form.current?.contains(focused)) acted.current = false;
  });

  const saving: SaveState = field.saving ? { phase: "saving" } : field.failure ? { phase: "failed", message: field.failure } : field.saved ? { phase: "saved" } : { phase: "idle" };
  return (
    <form
      className="settings-secret ai-key"
      onSubmit={(event) => { event.preventDefault(); act(entry.submit)(); }}
      // Focus the owner moved away is not brought back. A button switched off while its save runs loses focus by itself.
      onBlur={(event) => { if (!busy.current && event.target.isConnected && !event.currentTarget.contains(event.relatedTarget)) acted.current = false; }}
      ref={form}
    >
      {entering
        ? <label htmlFor={id}>API key</label>
        : <span className="settings-secret-name" id={`${id}-label`}>API key</span>}
      <p id={`${id}-state`}>
        {field.replacing && state.mode === "saved"
          ? "Type the new key. The old one stays until the new one is saved."
          : savedUnderneath && !field.unsure ? `${state.line} The key typed below is not saved: save it in its place, or cancel.` : state.line}
      </p>
      {entering ? (
        <div className="settings-secret-entry">
          <input
            aria-describedby={`${id}-state ${id}-how`}
            autoComplete="off"
            id={id}
            {...keyInputProps(entry, field)}
            ref={input}
            spellCheck={false}
            type="password"
            value={field.text}
          />
          <button className="home-primary" disabled={field.saving || !keyIsHeld(field.text)} type="submit">{field.saving ? "Saving…" : "Save"}</button>
          {field.replacing || keyIsHeld(field.text) ? <button className="home-link" disabled={field.saving} onClick={act(entry.cancel)} type="button">Cancel</button> : null}
        </div>
      ) : null}
      {state.mode === "saved" && !entering ? (
        <div aria-describedby={`${id}-state`} aria-labelledby={`${id}-label`} className="settings-secret-entry" role="group">
          <button aria-label="Replace API key" className="home-secondary" onClick={act(entry.replace)} ref={replace} type="button">Replace</button>
          <button aria-label="Remove API key" className="home-link" disabled={field.saving} onClick={act(entry.remove)} type="button">Remove</button>
        </div>
      ) : null}
      {entering ? <small id={`${id}-how`}>The key has its own Save button. Nothing else on this page saves it.</small> : null}
      {note ? <p className="ai-dropped" role="status">{note}</p> : null}
      {field.unsure === "saved" ? <p className="settings-save failed" role="alert">The answer did not arrive, so this key may already be saved. Save it again to be sure, or cancel.</p> : null}
      {field.unsure === "removed" ? <p className="settings-save failed" role="alert">The answer did not arrive, so the key may already be removed. Reload the page to see, or remove it again.</p> : null}
      <SaveNote state={saving} />
    </form>
  );
}
