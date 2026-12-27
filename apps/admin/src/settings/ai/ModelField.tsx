import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { messageOf } from "../../admin-api.js";
import { SaveNote } from "../SaveNote.js";
import { TextField } from "../TextField.js";
import { useAutosave } from "../autosave.js";
import { Field } from "../controls.js";
import type { SectionProps } from "../types.js";
import { modelOptions } from "./ai.js";
import { AiDestinations, AiSaves, settledFor } from "./saves.js";

type Listed =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "loaded"; models: Array<{ id: string; name: string }> }
  | { phase: "failed"; message: string };

const OTHER = "\u0000other";

/**
 * The model, chosen from a list the server fetches just now. OpenRegulars picks none. While
 * AI is on the list is fetched when the screen opens and whenever the server or key
 * changes; while it is off, only when asked. A name that is not listed can always be typed.
 */
export function ModelField({ model, auto, canEdit, listFor, run, onSave }: {
  model: string | undefined;
  /** Whether the list may be fetched without a click: AI is on and this person may change settings. */
  auto: boolean;
  canEdit: boolean;
  /** Changes when the list could be different: another service, address or key. */
  listFor: string;
  run: SectionProps["run"];
  onSave: (model: string) => Promise<unknown>;
}) {
  const [listed, setListed] = useState<Listed>({ phase: "idle" });
  const [typing, setTyping] = useState(false);
  const asked = useRef(0);
  const choice = useAutosave<{ model: string }>({ model: model ?? "" }, useCallback((patch) => onSave(patch.model ?? ""), [onSave]));

  const queue = useContext(AiSaves);
  const destinations = useContext(AiDestinations);
  const fetchList = useCallback(async (clicked: boolean) => {
    const seen = destinations.onScreen();
    const mine = ++asked.current;
    setListed({ phase: "loading" });
    try {
      // The list is for what is saved, so it is not asked for while the screen shows something else.
      const why = clicked ? await settledFor(queue, seen, destinations.saved) : await queue.quiet();
      if (mine !== asked.current) return;
      if (why) {
        setListed({ phase: "failed", message: `${why} The list was not fetched.` });
        return;
      }
      const { models } = await run("models") as { models: Array<{ id: string; name: string }> };
      if (mine === asked.current) setListed({ phase: "loaded", models });
    } catch (cause) {
      if (mine === asked.current) setListed({ phase: "failed", message: messageOf(cause, "Could not list the models. Try again.") });
    }
  }, [run, queue, destinations]);

  useEffect(() => {
    asked.current += 1;
    setTyping(false);
    if (auto) void fetchList(false);
    else setListed({ phase: "idle" });
  }, [auto, listFor, fetchList]);

  const saved = choice.draft.model || undefined;
  const options = modelOptions(listed.phase === "loaded" ? listed.models : undefined, saved);
  const helper = listed.phase === "loaded"
    ? "OpenRegulars picks no model for you. The list is what your service offers right now."
    : listed.phase === "idle"
      ? "OpenRegulars picks no model for you. Get the list from your service, or type a name."
      : "OpenRegulars picks no model for you.";

  return (
    <div className="ai-model">
      <Field helper={helper} label="Model">
        {(control) => (
          <select
            {...control}
            onChange={(event) => {
              if (event.target.value === OTHER) setTyping(true);
              else {
                setTyping(false);
                void choice.change({ model: event.target.value });
              }
            }}
            value={typing ? OTHER : saved ?? ""}
          >
            <option disabled value="">{listed.phase === "loading" ? "Getting the list…" : "Choose a model…"}</option>
            {options.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            <option value={OTHER}>Type a name that is not listed…</option>
          </select>
        )}
      </Field>
      <SaveNote state={choice.state} />
      {typing ? (
        <TextField
          helper="Exactly as your service names it, such as gemma4 or mistral-small-latest."
          label="Model name"
          onSave={onSave}
          value={model ?? ""}
        />
      ) : null}
      <div className="ai-list-state">
        {listed.phase === "failed" ? <p className="settings-save failed" role="alert">{listed.message}{saved ? ` ${saved} stays chosen.` : ""}</p> : null}
        {canEdit ? (
          <button className="home-link" disabled={listed.phase === "loading"} onClick={() => void fetchList(true)} type="button">
            <RefreshCw aria-hidden="true" className={listed.phase === "loading" ? "spin" : ""} size={14} />
            {listed.phase === "loading" ? "Getting the list…" : listed.phase === "idle" ? "Get the list of models" : "Get the list again"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
