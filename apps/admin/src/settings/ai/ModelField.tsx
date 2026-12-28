import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { SaveNote } from "../SaveNote.js";
import { TextField } from "../TextField.js";
import { useAutosave } from "../autosave.js";
import { Field } from "../controls.js";
import type { SectionProps } from "../types.js";
import { modelOptions } from "./ai.js";
import { createModelList, modelListHelper, shownList, type Listed, type ListedModel } from "./model-list.js";
import { AiDestinations, AiKeyHeld, AiSaves, settledFor } from "./saves.js";

const OTHER = "\u0000other";

/**
 * The model, chosen from a list the server fetches just now. OpenRegulars picks none. While
 * AI is on, an owner or admin gets the list when the screen opens and whenever the service,
 * address or key changes; otherwise only on a click. A name that is not listed can always be typed.
 */
export function ModelField({ model, auto, canEdit, listFor, run, onSave }: {
  model: string | undefined;
  /** Whether the list may be fetched without a click: AI is on and this person may change settings. */
  auto: boolean;
  canEdit: boolean;
  /** The server's name for the saved service, address and key: a list is shown only beside the one it was fetched for. */
  listFor: string;
  run: SectionProps["run"];
  onSave: (model: string) => Promise<unknown>;
}) {
  const [state, setState] = useState<Listed>({ phase: "idle" });
  const [typing, setTyping] = useState(false);
  const choice = useAutosave<{ model: string }>({ model: model ?? "" }, useCallback((patch) => onSave(patch.model ?? ""), [onSave]));

  const queue = useContext(AiSaves);
  const destinations = useContext(AiDestinations);
  const list = useMemo(() => createModelList({
    settle(clicked) {
      // Read at the click, before anything is awaited: what the list is being asked for.
      const seen = destinations.onScreen();
      return clicked ? settledFor(queue, seen, destinations.saved) : queue.quiet();
    },
    fetch: () => run("models") as Promise<{ models: ListedModel[]; list_for: string }>,
    show: setState
  }), [run, queue, destinations]);

  useEffect(() => {
    setTyping(false);
    list.changed(listFor, auto);
  }, [auto, listFor, list]);

  const listed = shownList(state, listFor, useContext(AiKeyHeld));
  const saved = choice.draft.model || undefined;
  const options = modelOptions(listed.phase === "loaded" ? listed.models : undefined, saved);
  const helper = modelListHelper(listed.phase, canEdit);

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
          <button className="home-link" disabled={listed.phase === "loading"} onClick={() => void list.ask(true)} type="button">
            <RefreshCw aria-hidden="true" className={listed.phase === "loading" ? "spin" : ""} size={14} />
            {listed.phase === "loading" ? "Getting the list…" : listed.phase === "idle" ? "Get the list of models" : "Get the list again"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
