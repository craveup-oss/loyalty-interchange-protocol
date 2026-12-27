import { useContext, useEffect, useMemo, useRef, useState, type HTMLInputTypeAttribute } from "react";
import { Field } from "./controls.js";
import { SettingsTyping } from "./page-context.js";
import { textAutosave } from "./text-autosave.js";

/**
 * A text field that saves shortly after typing stops, on leaving the field and
 * on leaving the section. If saving fails it says why and goes back to what
 * was saved.
 */
export function TextField({ label, helper, value, onSave, type = "text", placeholder, disabled }: {
  label: string;
  helper: string;
  /** The saved value. */
  value: string;
  onSave: (text: string) => Promise<unknown>;
  type?: HTMLInputTypeAttribute;
  placeholder?: string;
  disabled?: boolean;
}) {
  const [text, setText] = useState(value);
  const [error, setError] = useState("");
  const report = useContext(SettingsTyping);
  const latest = useRef({ value, onSave, report });
  latest.current = { value, onSave, report };

  const typing = useMemo(() => textAutosave({
    saved: () => latest.current.value,
    save: (next) => latest.current.onSave(next),
    show: setText,
    fail: setError,
    report: (step) => latest.current.report(step)
  }), []);
  useEffect(() => typing.savedChanged(value), [typing, value]);
  useEffect(() => () => typing.leave(), [typing]);

  return (
    <Field error={error} helper={helper} label={label}>
      {(control) => (
        <input
          {...control}
          disabled={control.disabled || disabled === true}
          onBlur={() => typing.leave()}
          onChange={(event) => typing.typed(event.target.value)}
          placeholder={placeholder}
          type={type}
          value={text}
        />
      )}
    </Field>
  );
}
