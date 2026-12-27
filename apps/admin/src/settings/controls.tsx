import { useId, type ReactNode } from "react";
import { useCanEdit } from "./page-context.js";

/** A bordered card in the middle column. Give it a title when it holds more than one thing. */
export function SettingsCard({ title, children }: { title?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={title ? id : undefined} className="settings-card">
      {title ? <h3 id={id}>{title}</h3> : null}
      {children}
    </section>
  );
}

/** The card beside a section, for facts the owner should always see. */
export function SideCard({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <aside aria-labelledby={id} className="settings-side-card">
      <h3 id={id}>{title}</h3>
      {children}
    </aside>
  );
}

export interface Choice<T extends string> {
  value: T;
  name: string;
  /** Two words on what kind of thing it is, such as "On your hardware". */
  kind: string;
  sentence: string;
}

/** A choice between a few alternatives, as large cards. Saves are the caller's: call `change` from useAutosave. */
export function ChoiceCards<T extends string>({ legend, value, choices, onChange, disabled }: {
  legend: string;
  value: T | undefined;
  choices: Array<Choice<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const name = useId();
  const canEdit = useCanEdit();
  return (
    <fieldset className="settings-choices" disabled={disabled === true || !canEdit}>
      <legend>{legend}</legend>
      <div>
        {choices.map((choice) => (
          <label className={choice.value === value ? "chosen" : undefined} key={choice.value}>
            <input checked={choice.value === value} name={name} onChange={() => onChange(choice.value)} type="radio" value={choice.value} />
            <strong>{choice.name}</strong>
            <small>{choice.kind}</small>
            <span>{choice.sentence}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** A switch with its name in bold and a sentence under it. `note` says why it cannot be changed. */
export function SwitchRow({ name, sentence, checked, onChange, disabled, note }: {
  name: string;
  sentence: ReactNode;
  checked: boolean;
  onChange?: (checked: boolean) => void;
  disabled?: boolean;
  note?: string;
}) {
  const id = useId();
  const canEdit = useCanEdit();
  return (
    <div className="settings-switch">
      <div>
        <label htmlFor={id}>{name}</label>
        <p id={`${id}-sentence`}>{sentence}</p>
        {note ? <p className="settings-fixed" id={`${id}-note`}>{note}</p> : null}
      </div>
      <input
        aria-describedby={note ? `${id}-sentence ${id}-note` : `${id}-sentence`}
        checked={checked}
        disabled={disabled === true || !canEdit}
        id={id}
        onChange={(event) => onChange?.(event.target.checked)}
        role="switch"
        type="checkbox"
      />
    </div>
  );
}

/**
 * A label, any control, and the helper sentence every field has. The control
 * gets the ids that tie it to both; `error` takes the helper's place.
 */
export function Field({ label, helper, error, children }: {
  label: string;
  helper: string;
  error?: string;
  children: (control: { id: string; "aria-describedby": string; "aria-invalid": boolean; disabled: boolean }) => ReactNode;
}) {
  const id = useId();
  const canEdit = useCanEdit();
  return (
    <div className="settings-field">
      <label htmlFor={id}>{label}</label>
      {children({ id, "aria-describedby": `${id}-helper`, "aria-invalid": Boolean(error), disabled: !canEdit })}
      {error
        ? <p className="settings-save failed" id={`${id}-helper`} role="alert">Could not save. {error}</p>
        : <p id={`${id}-helper`}>{helper}</p>}
    </div>
  );
}
