import { useContext, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { messageOf } from "../../admin-api.js";
import { Field } from "../controls.js";
import { delayedSave } from "../delayed-save.js";
import { SettingsTyping, useHeldText } from "../page-context.js";
import { TEXT_SAVE_AFTER_MS } from "../text-autosave.js";
import { addressIsHeld, addressProblem, addressReadyToSave } from "./ai.js";
import { AiSaves } from "./saves.js";

/**
 * The server address. It saves after a pause once it reads as a whole address, and on
 * leaving the field. Half-typed text is only pointed out when the owner leaves.
 */
export function AddressField({ value, placeholder, helper, onSave, onScreen, onScreenChanged }: {
  value: string;
  /** Always holds the text the owner sees in this field. */
  onScreen: MutableRefObject<string>;
  /** Called after that text changed, whether typed or put there by a newer save. */
  onScreenChanged: () => void;
  placeholder: string | undefined;
  helper: string;
  onSave: (address: string) => Promise<unknown>;
}) {
  const [text, setText] = useState(value);
  const [problem, setProblem] = useState("");
  const report = useContext(SettingsTyping);
  const queue = useContext(AiSaves);
  const live = useRef({ value, onSave, report, typing: false });
  live.current = { ...live.current, value, onSave, report };

  const saver = useMemo(() => delayedSave<string>((typed) => {
    const now = live.current;
    const wasTyping = now.typing;
    now.typing = false;
    if (typed.trim() !== now.value.trim()) {
      now.onSave(typed.trim()).catch((cause: unknown) => {
        setProblem(`Could not save. ${messageOf(cause, "Try again.")}`);
      });
    }
    // After the save has started, so the page never says "saved" in between.
    if (wasTyping) now.report("typed");
  }, TEXT_SAVE_AFTER_MS), []);

  function leave(typed: string) {
    const wrong = addressProblem(typed);
    if (wrong) {
      // Nothing is sent: the text stays for the owner to finish.
      saver.cancel();
      if (live.current.typing) live.current.report("typed");
      live.current.typing = false;
      latestProblem.current = wrong;
      setProblem(wrong);
      return;
    }
    saver.set(typed);
    saver.flush();
  }

  const latestText = useRef(text);
  latestText.current = text;
  onScreen.current = text;
  useEffect(onScreenChanged, [text, onScreenChanged]);
  const latestProblem = useRef(problem);
  latestProblem.current = problem;
  useEffect(() => queue.register({
    flush: () => { if (live.current.typing) leave(latestText.current); },
    // Text that was refused, or is not an address, stays in the field: the screen then shows what is not saved.
    blocked: () => live.current.typing
      ? "The server address is still being typed."
      : addressIsHeld({ text: latestText.current, saved: live.current.value, problem: latestProblem.current, typing: false })
        ? "The server address on this screen is not saved. Correct it first."
        : undefined
  }), [queue]);
  useEffect(() => { if (!live.current.typing) setText(value); }, [value]);
  useEffect(() => () => saver.flush(), [saver]);

  // "typing" is not state, but every change to it comes with a change to the text or the problem.
  useHeldText(addressIsHeld({ text, saved: value, problem, typing: live.current.typing }));

  function typed(next: string) {
    if (!live.current.typing) live.current.report("typing");
    live.current.typing = true;
    setProblem("");
    onScreen.current = next;
    setText(next);
    if (addressReadyToSave(next)) saver.set(next);
    else saver.cancel();
  }

  return (
    <Field helper={helper} label="Server address">
      {(control) => (
        <>
          <input
            {...control}
            aria-describedby={problem ? `${control.id}-problem ${control["aria-describedby"]}` : control["aria-describedby"]}
            aria-invalid={Boolean(problem)}
            autoCapitalize="none"
            autoComplete="off"
            inputMode="url"
            onBlur={() => { if (live.current.typing) leave(text); }}
            onChange={(event) => typed(event.target.value)}
            placeholder={placeholder}
            spellCheck={false}
            type="text"
            value={text}
          />
          {problem ? <p className="settings-save failed" id={`${control.id}-problem`} role="alert">{problem}</p> : null}
        </>
      )}
    </Field>
  );
}
