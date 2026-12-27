import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Field } from "../controls.js";
import { SettingsTyping } from "../page-context.js";
import { textAutosave } from "../text-autosave.js";

/** A few lines of text that save like every other text field: after a pause, and on leaving. */
export function NoteField({ label, helper, value, placeholder, limit, onSave }: {
  label: string;
  helper: string;
  value: string;
  placeholder: string;
  limit: number;
  onSave: (text: string) => Promise<unknown>;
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
    <Field error={error} helper={`${helper} ${text.length} of ${limit} characters.`} label={label}>
      {(control) => (
        <textarea
          {...control}
          maxLength={limit}
          onBlur={() => typing.leave()}
          onChange={(event) => typing.typed(event.target.value)}
          placeholder={placeholder}
          rows={4}
          value={text}
        />
      )}
    </Field>
  );
}
