import { useState, type FormEvent } from "react";
import { CommandButton } from "../components/ui/index.js";
import {
  currencyStep, primaryUnit, toMajor, toMinor, withEarnRate, withStampThreshold,
  type EditableProgram
} from "./program-form.js";

export function ProgramRulesForm({ program, busy, onSave }: {
  program: EditableProgram;
  busy: boolean;
  onSave: (program: EditableProgram) => void;
}) {
  const policy = program.visit_stamp_policy;
  const earnsBySpend = primaryUnit(program) === "points";
  const [name, setName] = useState(program.name ?? "");
  const [points, setPoints] = useState(String(program.earn_rate.points));
  const [spend, setSpend] = useState(String(toMajor(program.earn_rate.spend_minor_units, program.currency)));
  const [threshold, setThreshold] = useState(String(policy?.threshold ?? ""));

  function submit(event: FormEvent) {
    event.preventDefault();
    const named = { ...program, name: name.trim() };
    const earning = earnsBySpend
      ? withEarnRate(named, Number(points), toMinor(Number(spend), program.currency))
      : named;
    onSave(policy ? withStampThreshold(earning, Number(threshold)) : earning);
  }

  return (
    <form className="rules-form" onSubmit={submit}>
      <label>Program name
        <input maxLength={255} onChange={(event) => setName(event.target.value)} pattern=".*\S.*" required value={name} />
      </label>
      {earnsBySpend ? (
        <>
          <label>Points earned
            <input min={0} onChange={(event) => setPoints(event.target.value)} required step={1} type="number" value={points} />
          </label>
          <label>For every ({program.currency})
            <input min={currencyStep(program.currency)} onChange={(event) => setSpend(event.target.value)} required step={currencyStep(program.currency)} type="number" value={spend} />
          </label>
        </>
      ) : null}
      {policy ? (
        <label>{policy.unit === "stamps" ? "Stamps to fill the card" : "Visits to earn the reward"}
          <input min={1} onChange={(event) => setThreshold(event.target.value)} required step={1} type="number" value={threshold} />
        </label>
      ) : null}
      <CommandButton disabled={busy} type="submit">Save draft</CommandButton>
    </form>
  );
}
