import { useEffect, useRef, useState, type FormEvent } from "react";
import { CommandButton } from "../components/ui/index.js";
import {
  applyRewardFields, currencyStep, highestRedeemableCost, primaryUnit, rewardFields,
  type EditableProgram, type ProgramReward, type RewardFields
} from "./program-form.js";

const newReward: RewardFields = { name: "", description: "", cost: 100, type: "amount_off", value: 5 };

export function RewardForm({ program, reward, busy, onCancel, onSave }: {
  program: EditableProgram;
  reward?: ProgramReward;
  busy: boolean;
  onCancel: () => void;
  onSave: (reward: ProgramReward) => void;
}) {
  const maximumCost = highestRedeemableCost(program);
  const [fields, setFields] = useState(() => (reward && rewardFields(reward, program.currency)) ??
    { ...newReward, cost: Math.min(newReward.cost, maximumCost ?? newReward.cost) });
  const dialog = useRef<HTMLDialogElement>(null);
  const cardReward = reward?.reward_id !== undefined &&
    program.visit_stamp_policy?.issue_reward_id === reward.reward_id;
  const update = (changes: Partial<RewardFields>) => setFields((current) => ({ ...current, ...changes }));

  useEffect(() => { dialog.current?.showModal(); }, []);

  function submit(event: FormEvent) {
    event.preventDefault();
    onSave(applyRewardFields(program, fields, reward));
  }

  return (
    <dialog aria-labelledby="reward-form-title" className="reward-dialog" onCancel={onCancel} ref={dialog}>
      <form className="rules-form" onSubmit={submit}>
        <h3 id="reward-form-title">{reward ? "Edit reward" : "Add reward"}</h3>
        <label>Name
          <input maxLength={120} onChange={(event) => update({ name: event.target.value })} pattern=".*\S.*" required value={fields.name} />
        </label>
        <label>Description (optional)
          <input maxLength={2000} onChange={(event) => update({ description: event.target.value })} value={fields.description} />
        </label>
        {cardReward ? <p className="setup-note">Guests get this when the card is full. Change the card length in the program rules.</p> : (
          <label>Cost ({reward?.cost?.unit ?? primaryUnit(program)})
            <input max={maximumCost} min={0} onChange={(event) => update({ cost: event.target.valueAsNumber })} required step={1} type="number" value={Number.isNaN(fields.cost) ? "" : fields.cost} />
          </label>
        )}
        <label>Type
          <select onChange={(event) => update({ type: event.target.value as RewardFields["type"] })} value={fields.type}>
            <option value="amount_off">Money off</option><option value="free_item">Free item</option>
          </select>
        </label>
        <label>{fields.type === "free_item" ? "Worth up to" : "Amount off"} ({program.currency})
          <input min={currencyStep(program.currency)} onChange={(event) => update({ value: event.target.valueAsNumber })} required step={currencyStep(program.currency)} type="number" value={Number.isNaN(fields.value) ? "" : fields.value} />
        </label>
        <div className="setup-actions">
          <CommandButton onClick={onCancel} type="button" variant="text">Cancel</CommandButton>
          <CommandButton disabled={busy} type="submit">Save to draft</CommandButton>
        </div>
      </form>
    </dialog>
  );
}
