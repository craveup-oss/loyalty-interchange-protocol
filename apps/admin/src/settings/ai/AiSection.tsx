import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type MutableRefObject } from "react";
import { SaveNote } from "../SaveNote.js";
import { TextField } from "../TextField.js";
import { useAutosave } from "../autosave.js";
import { ChoiceCards, Field, SettingsCard, SwitchRow, type Choice } from "../controls.js";
import type { SectionChange, SectionProps } from "../types.js";
import { AddressField } from "./AddressField.js";
import { KeyField } from "./KeyField.js";
import { ModelField } from "./ModelField.js";
import { NoteField } from "./NoteField.js";
import { ProviderCards } from "./ProviderCards.js";
import { TestConnection } from "./TestConnection.js";
import { TryIt } from "./TryIt.js";
import { UsageCard } from "./UsageCard.js";
import {
  KEY_DROPPED_NOTE,
  keyState,
  keyWasDropped,
  providerChoices,
  thinkingHelper,
  timeoutHelper,
  type AiCreativity,
  type AiInfo,
  type AiProviderKind,
  type AiThinking,
  type AiValues
} from "./ai.js";
import "./ai.css";
import { AiDestinations, AiKeyHeld, AiSaves, createLatest, createSaveQueue, pendingProvider, saveKeyFor, type Destination, type Destinations } from "./saves.js";

const CREATIVITY: Array<Choice<AiCreativity>> = [
  { value: "precise", name: "Close to the facts", kind: "Plain", sentence: "Short, direct sentences and nothing decorative." },
  { value: "balanced", name: "Balanced", kind: "Usual", sentence: "The service's own usual way of writing." },
  { value: "expressive", name: "More expressive", kind: "Vivid", sentence: "Warmer and more personal in how things are said." }
];
const DOCKER_HINT = "If OpenRegulars runs in Docker, “localhost” means the container itself, not your computer: use host.docker.internal or the computer's address on your network.";

type Save = (change: SectionChange) => Promise<unknown>;

function ConnectionCard({ values, info, provider, section, canEdit, secretStorage, run, save, saveKey, addressOnScreen, onAddressOnScreen, keyDropped, keyNote, onKeyNote, onKeyHeld }: Pick<SectionProps, "section" | "canEdit" | "secretStorage" | "run"> & {
  values: AiValues;
  info: AiInfo;
  /** The card shown as chosen, which may be a click the server has not confirmed yet. */
  provider: AiProviderKind;
  save: Save;
  saveKey: (value: string | null, enteredFor: Destination) => Promise<unknown>;
  /** The address text on screen, kept for whoever needs to know what a click was for. */
  addressOnScreen: MutableRefObject<string>;
  /** Called after the address text on screen changed, however it changed. */
  onAddressOnScreen: () => void;
  keyDropped: boolean;
  /** Why a typed key was cleared. Kept above the key field, which is replaced with the service. */
  keyNote: string;
  onKeyNote: (note: string) => void;
  onKeyHeld: (holding: boolean) => void;
}) {
  const card = info.cards[provider];
  const key = section.secrets["api_key"] ?? { set: false };
  const saveValue = useCallback((name: keyof AiValues) => (value: unknown) => save({ values: { [name]: value } }), [save]);
  const thinking = useAutosave<{ thinking: AiThinking }>({ thinking: values.thinking ?? "automatic" }, useCallback((patch) => save({ values: patch }), [save]));
  const fixedHost = card.flow.host;
  // Another card starts from its own address, so the old one is not shown while the choice is being saved.
  const address = provider === values.provider ? values.address ?? "" : "";
  if (!card.address) addressOnScreen.current = "";
  return (
    <SettingsCard title="Connection">
      {card.address ? (
        <AddressField
          helper={card.default_address
            ? `Leave empty for ${card.default_address}. ${DOCKER_HINT}`
            : `The address of the server's API, usually ending in /v1. ${DOCKER_HINT}`}
          key={`address-${provider}`}
          onSave={saveValue("address")}
          onScreen={addressOnScreen}
          onScreenChanged={onAddressOnScreen}
          placeholder={card.default_address ?? "https://"}
          value={address}
        />
      ) : (
        <div className="settings-field">
          <span className="settings-secret-name">Server address</span>
          <p>{fixedHost ? `Always ${fixedHost}. There is nothing to type.` : "Set by the service. There is nothing to type."}</p>
        </div>
      )}
      <ModelField
        auto={values.enabled && canEdit}
        canEdit={canEdit}
        listFor={info.list_for}
        model={values.model}
        onSave={saveValue("model")}
        run={run}
      />
      <KeyField key={`key-${provider}`} note={keyNote} onHeld={onKeyHeld} onNote={onKeyNote} onSave={saveKey} state={keyState(card, key, secretStorage, canEdit)} />
      {keyDropped && card.key !== "none" ? <p className="ai-dropped" role="status">{KEY_DROPPED_NOTE}</p> : null}
      {card.thinking ? (
        <>
          <Field helper={thinkingHelper(thinking.draft.thinking)} label="Thinking">
            {(control) => (
              <select {...control} onChange={(event) => void thinking.change({ thinking: event.target.value as AiThinking })} value={thinking.draft.thinking}>
                <option value="automatic">Automatic</option>
                <option value="off">Off</option>
              </select>
            )}
          </Field>
          <SaveNote state={thinking.state} />
        </>
      ) : null}
      <TextField
        helper={timeoutHelper(provider === values.provider ? info.default_timeout_seconds : card.default_timeout_seconds)}
        label="Timeout in seconds"
        onSave={saveValue("timeout_seconds")}
        placeholder={String(provider === values.provider ? info.default_timeout_seconds : card.default_timeout_seconds)}
        value={values.timeout_seconds === undefined ? "" : String(values.timeout_seconds)}
      />
      <TestConnection canEdit={canEdit} info={info} run={run} />
    </SettingsCard>
  );
}

function WritingCard({ values, info, save }: { values: AiValues; info: AiInfo; save: Save }) {
  const choices = useAutosave<{ creativity: AiCreativity; only_promise_from_facts: boolean }>(
    { creativity: values.creativity ?? "balanced", only_promise_from_facts: values.only_promise_from_facts },
    useCallback((patch) => save({ values: patch }), [save])
  );
  const thisMonth = "this_month" in info.usage ? info.usage.this_month : undefined;
  return (
    <SettingsCard title="How it writes">
      <ChoiceCards choices={CREATIVITY} legend="Creativity" onChange={(creativity) => void choices.change({ creativity })} value={choices.draft.creativity} />
      <p className="ai-lead">Creativity changes how things are said, never the facts.</p>
      <SwitchRow
        checked={choices.draft.only_promise_from_facts}
        name="Promise nothing beyond the facts"
        onChange={(checked) => void choices.change({ only_promise_from_facts: checked })}
        sentence="The model is told to offer no reward, discount, free item or date that is not in the guest's details or in a note you typed yourself. This is an instruction to the model, not a guarantee, so read every draft."
      />
      <SaveNote state={choices.state} />
      <NoteField
        helper="In your own words: how your restaurant talks to its regulars. Leave empty to use the built-in note shown in grey."
        label="How we sound"
        limit={info.guidance.limit}
        onSave={(guidance) => save({ values: { guidance } })}
        placeholder={info.guidance.built_in}
        value={values.guidance ?? ""}
      />
      <div className="ai-rules">
        <p>These rules are always sent ahead of your note. They cannot be changed or switched off:</p>
        <ul>
          {info.guidance.fixed_rules.map((rule) => <li key={rule}>{rule}</li>)}
        </ul>
        {choices.draft.only_promise_from_facts ? (
          <>
            <p>While “Promise nothing beyond the facts” is on, this is sent too:</p>
            <ul><li>{info.guidance.promise_rule}</li></ul>
          </>
        ) : null}
      </div>
      <TextField
        helper={`Every request counts: tests, samples and drafts. At the limit nothing more is sent until next month. Leave empty for no limit.${thisMonth === undefined ? "" : ` So far this month: ${thisMonth}.`}`}
        label="Requests allowed each month"
        onSave={(limit) => save({ values: { monthly_request_limit: limit } })}
        value={values.monthly_request_limit === undefined ? "" : String(values.monthly_request_limit)}
      />
    </SettingsCard>
  );
}

export function AiSection(props: SectionProps) {
  const { section, canEdit, secretStorage, run } = props;
  const values = section.values as unknown as AiValues;
  const info = section.info as unknown as AiInfo;
  const queue = useMemo(createSaveQueue, []);
  const [keyDropped, setKeyDropped] = useState(false);
  const latest = useMemo(() => createLatest(section), []);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  latest.shown(section);
  const upstream = props.save;

  // Every save of this section passes here: it is waited for before a test, and a key it drops is said at once.
  const save = useCallback((change: SectionChange) => queue.track((async () => {
    const before = latest.get();
    const started = latest.started();
    const after = await upstream(change);
    // Counts only until the redraw asked for here, which shows what the page holds as newest.
    latest.answered(after, started);
    redraw();
    if (keyWasDropped(before, after, change)) setKeyDropped(true);
    else if (change.secrets?.["api_key"]) setKeyDropped(false);
    return after;
  })()), [queue, upstream, latest, redraw]);

  const providerOnScreen = useRef(values.provider);
  const addressOnScreen = useRef(values.address ?? "");
  const [keyNote, setKeyNote] = useState("");
  const [keyHeld, setKeyHeld] = useState(false);
  const watching = useMemo(() => new Set<() => void>(), []);
  const screenChanged = useCallback(() => { for (const listener of [...watching]) listener(); }, [watching]);
  const destinations = useMemo<Destinations>(() => ({
    subscribe(listener) {
      watching.add(listener);
      return () => { watching.delete(listener); };
    },
    onScreen: () => ({ provider: providerOnScreen.current, address: addressOnScreen.current }),
    saved: () => {
      const saved = latest.get().values as unknown as AiValues;
      return { provider: saved.provider, address: saved.address ?? "" };
    }
  }), []);
  const saveKey = useCallback((value: string | null, enteredFor: Destination) => saveKeyFor(queue, enteredFor, destinations.saved, save, value, () => save({ values: {} })), [queue, destinations, save]);

  const enabled = useAutosave<{ enabled: boolean }>({ enabled: values.enabled }, useCallback((patch) => save({ values: patch }), [save]));
  const chosen = useAutosave<{ provider: AiProviderKind }>({ provider: values.provider }, useCallback(async (patch) => {
    pendingProvider.set(patch.provider);
    try {
      await save({ values: patch });
    } finally {
      pendingProvider.set(undefined);
    }
  }, [save]));
  useEffect(() => () => pendingProvider.set(undefined), []);

  const provider = chosen.draft.provider;
  providerOnScreen.current = provider;
  useEffect(screenChanged, [provider, screenChanged]);
  const flow = provider === values.provider ? info.flow : info.cards[provider].flow;
  // A refusal to switch on names what was missing then: it goes once the settings have changed.
  const refusedAt = useRef<string>();
  if (enabled.state.phase !== "failed") refusedAt.current = undefined;
  else refusedAt.current ??= info.stamp;
  const switchRefusalIsStale = refusedAt.current !== undefined && refusedAt.current !== info.stamp;

  return (
    <AiSaves.Provider value={queue}>
      <AiDestinations.Provider value={destinations}>
      <AiKeyHeld.Provider value={keyHeld}>
      <SettingsCard>
        <SwitchRow
          checked={enabled.draft.enabled}
          name="Use AI to write drafts"
          onChange={(checked) => void enabled.change({ enabled: checked })}
          sentence="While this is off, nothing is written with AI. You can still set everything up below and test the connection first. AI only ever writes a draft for you to read: it never sends a message, changes points or publishes anything."
        />
        {switchRefusalIsStale ? null : <SaveNote state={enabled.state} />}
      </SettingsCard>
      <SettingsCard>
        <ProviderCards
          canEdit={canEdit}
          choices={providerChoices(info, provider, flow)}
          onChange={(next) => void chosen.change({ provider: next })}
          showWhy={!info.private_addresses}
          value={provider}
        />
        <p className="ai-lead">Choosing another service starts again from its own address, with no model chosen and no saved key.</p>
        <SaveNote state={chosen.state} />
      </SettingsCard>
      <ConnectionCard addressOnScreen={addressOnScreen} keyNote={keyNote} onAddressOnScreen={screenChanged} onKeyHeld={setKeyHeld} onKeyNote={setKeyNote} canEdit={canEdit} info={info} keyDropped={keyDropped} provider={provider} run={run} save={save} saveKey={saveKey} secretStorage={secretStorage} section={section} values={values} />
      <WritingCard info={info} save={save} values={values} />
      <TryIt canEdit={canEdit} enabled={values.enabled} info={info} run={run} />
      <UsageCard usage={info.usage} />
      </AiKeyHeld.Provider>
      </AiDestinations.Provider>
    </AiSaves.Provider>
  );
}
