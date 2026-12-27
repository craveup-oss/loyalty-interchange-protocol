import { useContext, useEffect, useMemo, useRef, useState, type HTMLInputTypeAttribute } from "react";
import { messageOf } from "../admin-api.js";
import { Field } from "./controls.js";
import { delayedSave } from "./delayed-save.js";
import { SettingsTyping } from "./page-context.js";

const SAVE_AFTER_MS = 700;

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
  const typing = useRef(false);
  const report = useContext(SettingsTyping);
  const latest = useRef({ value, onSave, report });
  latest.current = { value, onSave, report };

  useEffect(() => {
    if (!typing.current) setText(value);
  }, [value]);

  const saver = useMemo(() => delayedSave<string>((next) => {
    typing.current = false;
    if (next !== latest.current.value) {
      latest.current.onSave(next).catch((cause: unknown) => {
        setError(messageOf(cause, "Try again."));
        if (!typing.current) setText(latest.current.value);
      });
    }
    // After the save has started, so the page never says "saved" in between.
    latest.current.report("typed");
  }, SAVE_AFTER_MS), []);
  useEffect(() => () => saver.flush(), [saver]);

  return (
    <Field error={error} helper={helper} label={label}>
      {(control) => (
        <input
          {...control}
          disabled={control.disabled || disabled === true}
          onBlur={() => saver.flush()}
          onChange={(event) => {
            if (!typing.current) report("typing");
            typing.current = true;
            setError("");
            setText(event.target.value);
            saver.set(event.target.value);
          }}
          placeholder={placeholder}
          type={type}
          value={text}
        />
      )}
    </Field>
  );
}
