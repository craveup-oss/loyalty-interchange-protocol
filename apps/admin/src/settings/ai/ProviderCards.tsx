import { useId } from "react";
import { LOCAL_OFF_WHY, type AiProviderKind, type ProviderChoice } from "./ai.js";

/** The five services as large cards. A card this server may not use stays visible and says why. */
export function ProviderCards({ choices, value, canEdit, showWhy, onChange }: {
  choices: ProviderChoice[];
  value: AiProviderKind;
  canEdit: boolean;
  /** Whether to explain, once under the cards, why some are switched off. */
  showWhy: boolean;
  onChange: (value: AiProviderKind) => void;
}) {
  const name = useId();
  return (
    <fieldset className="settings-choices ai-providers">
      <legend>Where the writing is done</legend>
      <div>
        {choices.map((choice) => {
          const usable = canEdit && choice.available;
          return (
            <label className={`${choice.value === value ? "chosen" : ""}${usable ? "" : " ai-unavailable"}${choice.available ? "" : " ai-off-here"}`} key={choice.value}>
              <input
                aria-describedby={`${name}-${choice.value}`}
                checked={choice.value === value}
                disabled={!usable}
                name={name}
                onChange={() => onChange(choice.value)}
                type="radio"
                value={choice.value}
              />
              <strong>{choice.name}</strong>
              <small>{choice.available ? choice.kind : "Switched off here"}</small>
              <span id={`${name}-${choice.value}`}>{choice.sentence}</span>
            </label>
          );
        })}
      </div>
      {showWhy ? <p className="ai-why">{LOCAL_OFF_WHY}</p> : null}
    </fieldset>
  );
}
