import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Check, Coffee, Star, Store } from "lucide-react";
import { adminWrite, messageOf } from "../admin-api.js";
import { CommandButton } from "../components/ui/index.js";
import type { AdminSnapshot, ProgramManagement } from "../types.js";
import { ConnectAi } from "./ConnectAi.js";
import { counted, currencyStep, formatMoney, toMinor } from "./program-form.js";

type Step = "welcome" | "restaurant" | "model" | "rules" | "test" | "guests" | "done";
const numberedSteps: Step[] = ["restaurant", "model", "rules", "test", "guests"];
const currencies = ["USD", "CAD", "GBP", "EUR", "AED", "KRW"];
const CSV_LIMIT_BYTES = 1_048_576;

interface Answers {
  restaurantName: string;
  currency: string;
  model: "stamps" | "points";
  pointsPerUnit: string;
  threshold: string;
  rewardName: string;
  rewardType: "free_item" | "amount_off";
  rewardValue: string;
  typicalOrder: string;
}

interface Preview {
  program: unknown;
  simulation: {
    unit: string;
    orders_to_reward: number;
    steps: Array<{ id: string; title: string; detail: string; balance: number }>;
  };
}

/** Sensible starting values; currencies without cents use larger amounts. */
function defaultsFor(model: Answers["model"], currency: string) {
  const scale = currencyStep(currency) === 1 ? 1_000 : 1;
  return model === "stamps"
    ? { model, threshold: "10", rewardName: "Free coffee", rewardType: "free_item", rewardValue: String(6 * scale), typicalOrder: String(8 * scale) } as const
    : { model, threshold: String(100 * scale), rewardName: `${formatMoney(toMinor(5 * scale, currency), currency)} off`, rewardType: "amount_off", rewardValue: String(5 * scale), typicalOrder: String(15 * scale) } as const;
}

const initialAnswers: Answers = { restaurantName: "", currency: "USD", pointsPerUnit: "1", ...defaultsFor("stamps", "USD") };

function toRequest(answers: Answers) {
  return {
    restaurant_name: answers.restaurantName,
    currency: answers.currency,
    model: answers.model,
    ...(answers.model === "points" ? { points_per_currency_unit: Number(answers.pointsPerUnit) } : {}),
    reward_threshold: Number(answers.threshold),
    reward: {
      name: answers.rewardName,
      type: answers.rewardType,
      value_minor_units: toMinor(Number(answers.rewardValue), answers.currency)
    },
    typical_order_minor_units: toMinor(Number(answers.typicalOrder), answers.currency)
  };
}

export function SetupGuide({ snapshot, onChanged, onClose }: {
  snapshot: AdminSnapshot;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [step, setStep] = useState<Step>("welcome");
  const [answers, setAnswers] = useState(initialAnswers);
  const [preview, setPreview] = useState<Preview>();
  const [csv, setCsv] = useState<{ name: string; text: string }>();
  const [importNote, setImportNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const position = numberedSteps.indexOf(step);
  const sampleGuests = snapshot.workspace?.state === "sample" ? snapshot.summary.active_members : 0;

  useEffect(() => { heading.current?.focus(); }, [step]);

  function update(changes: Partial<Answers>) {
    setAnswers((current) => ({ ...current, ...changes }));
  }

  function go(next: Step) {
    setError("");
    setStep(next);
  }

  async function attempt(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(messageOf(cause, "Something went wrong. Try again."));
    } finally {
      setBusy(false);
    }
  }

  const runTest = () => attempt(async () => {
    setPreview(await adminWrite<Preview>("/admin/api/v1/setup/preview", "POST", { answers: toRequest(answers) }));
    setStep("test");
  });

  const publish = () => attempt(async () => {
    const saved = await adminWrite<ProgramManagement>("/admin/api/v1/program/draft", "PUT", { program: preview?.program });
    await adminWrite("/admin/api/v1/program/publish", "POST", {
      expected_draft_version: saved.draft?.version,
      replace_sample_data: snapshot.workspace?.state === "sample"
    });
    await onChanged();
    setStep("guests");
  });

  const chooseFile = (file: File | undefined) => attempt(async () => {
    setCsv(undefined);
    if (!file) return;
    if (file.size > CSV_LIMIT_BYTES) throw new Error("Choose a CSV file smaller than 1 MB.");
    setCsv({ name: file.name, text: await file.text() });
  });

  const importGuests = () => attempt(async () => {
    const { import: result } = await adminWrite<{
      import: { created: number; updated: number; failed: number; errors: Array<{ row: number; detail: string }> };
    }>("/admin/api/v1/setup/members", "POST", { csv: csv?.text, idempotency_key: `setup-${crypto.randomUUID()}` });
    await onChanged();
    const added = result.created + result.updated;
    if (added === 0) throw new Error(`No guests were added. Row ${result.errors[0]?.row}: ${result.errors[0]?.detail}`);
    setImportNote(result.failed > 0
      ? `${added} guests added. ${result.failed} rows need attention, starting with row ${result.errors[0]?.row}: ${result.errors[0]?.detail}`
      : `${added} ${added === 1 ? "guest" : "guests"} added.`);
    setStep("done");
  });

  function submit(action: () => void) {
    return (event: FormEvent) => {
      event.preventDefault();
      action();
    };
  }

  const title = (value: string) => <h1 ref={heading} tabIndex={-1}>{value}</h1>;
  const actions = (back: Step | undefined, primary: ReactNode) => (
    <div className="setup-actions">
      {back ? <CommandButton icon={<ArrowLeft size={15} />} onClick={() => go(back)} type="button" variant="text">Back</CommandButton> : <span />}
      {primary}
    </div>
  );
  const next = (label: string) => (
    <CommandButton disabled={busy} type="submit">{busy ? "Working" : label}<ArrowRight size={16} /></CommandButton>
  );

  return (
    <main className="setup-page">
      <div className="setup-card">
        {position >= 0 ? (
          <div className="setup-progress" role="progressbar" aria-label="Setup progress" aria-valuemin={1} aria-valuemax={numberedSteps.length} aria-valuenow={position + 1}>
            <span>Step {position + 1} of {numberedSteps.length}</span>
            <div>{numberedSteps.map((item, index) => <i className={index <= position ? "filled" : ""} key={item} />)}</div>
          </div>
        ) : null}

        {step === "welcome" ? (
          <>
            <div className="brand-mark"><Store size={21} /></div>
            {title("Set up your loyalty program")}
            <p className="setup-lead">Answer a few questions, watch a test order run, then go live. You can change everything later.</p>
            <div className="setup-choices">
              <button autoFocus onClick={() => go("restaurant")} type="button">
                <strong>Set up my restaurant</strong><span>Start with your name and first reward</span>
              </button>
              <button onClick={onClose} type="button">
                <strong>Look around first</strong><span>Explore with sample guests and orders</span>
              </button>
            </div>
          </>
        ) : null}

        {step === "restaurant" ? (
          <form onSubmit={submit(() => go("model"))}>
            {title("What is your restaurant called?")}
            <label>Restaurant name
              <input maxLength={120} onChange={(event) => update({ restaurantName: event.target.value })} pattern=".*\S.*" placeholder="Corner Coffee" required value={answers.restaurantName} />
            </label>
            <label>Currency
              <select onChange={(event) => update({ currency: event.target.value, ...defaultsFor(answers.model, event.target.value) })} value={answers.currency}>
                {currencies.map((currency) => <option key={currency}>{currency}</option>)}
              </select>
            </label>
            {actions("welcome", next("Continue"))}
          </form>
        ) : null}

        {step === "model" ? (
          <form onSubmit={submit(() => go("rules"))}>
            {title("How should guests earn?")}
            <fieldset className="setup-choices">
              <legend className="visually-hidden">Program type</legend>
              {([
                ["stamps", Coffee, "Stamp card", "One stamp per order. Good for coffee, lunch, and quick visits"],
                ["points", Star, "Points", "Points for every amount spent. Good when order sizes vary"]
              ] as const).map(([model, Icon, name, detail]) => (
                <label className={answers.model === model ? "selected" : ""} key={model}>
                  <input checked={answers.model === model} name="model" onChange={() => update(defaultsFor(model, answers.currency))} type="radio" />
                  <Icon aria-hidden="true" size={19} /><span><strong>{name}</strong><span>{detail}</span></span>
                </label>
              ))}
            </fieldset>
            {actions("restaurant", next("Continue"))}
          </form>
        ) : null}

        {step === "rules" ? (
          <form onSubmit={submit(() => void runTest())}>
            {title("What is the first reward?")}
            {answers.model === "points" ? (
              <label>Points earned per {answers.currency} 1
                <input max={1000} min={1} onChange={(event) => update({ pointsPerUnit: event.target.value })} required step={1} type="number" value={answers.pointsPerUnit} />
              </label>
            ) : null}
            <label>{answers.model === "stamps" ? "Orders to fill the card" : "Points needed"}
              <input max={answers.model === "stamps" ? 100 : 1_000_000} min={1} onChange={(event) => update({ threshold: event.target.value })} required step={1} type="number" value={answers.threshold} />
            </label>
            <label>Reward name
              <input maxLength={120} onChange={(event) => update({ rewardName: event.target.value })} pattern=".*\S.*" required value={answers.rewardName} />
            </label>
            <div className="setup-pair">
              <label>Reward type
                <select onChange={(event) => update({ rewardType: event.target.value as Answers["rewardType"] })} value={answers.rewardType}>
                  <option value="free_item">Free item</option><option value="amount_off">Money off</option>
                </select>
              </label>
              <label>{answers.rewardType === "free_item" ? "Worth up to" : "Amount off"} ({answers.currency})
                <input min={currencyStep(answers.currency)} onChange={(event) => update({ rewardValue: event.target.value })} required step={currencyStep(answers.currency)} type="number" value={answers.rewardValue} />
              </label>
            </div>
            <label>Typical order ({answers.currency})
              <input aria-describedby="typical-order-note" min={currencyStep(answers.currency)} onChange={(event) => update({ typicalOrder: event.target.value })} required step={currencyStep(answers.currency)} type="number" value={answers.typicalOrder} />
              <small id="typical-order-note">Only used for the test order on the next screen.</small>
            </label>
            {actions("model", next("Run a test order"))}
          </form>
        ) : null}

        {step === "test" && preview ? (
          <>
            {title(`Guests get a reward after ${preview.simulation.orders_to_reward.toLocaleString("en-US")} ${preview.simulation.orders_to_reward === 1 ? "order" : "orders"}`)}
            <p className="setup-lead">Your rules just ran through the loyalty engine. Nothing was saved.</p>
            <ol className="setup-timeline">
              {preview.simulation.steps.map((item) => (
                <li key={item.id}>
                  <Check aria-hidden="true" size={15} />
                  <div><strong>{item.title}</strong><span>{item.detail}</span></div>
                  <span>{counted(item.balance, preview.simulation.unit)}</span>
                </li>
              ))}
            </ol>
            {sampleGuests > 0 ? <p className="setup-note">Going live removes the {sampleGuests} sample guests and their activity.</p> : null}
            {actions("rules", <CommandButton disabled={busy} onClick={() => void publish()}>{busy ? "Publishing" : "Go live"}</CommandButton>)}
          </>
        ) : null}

        {step === "guests" ? (
          <form onSubmit={submit(() => void importGuests())}>
            {title("Bring your existing guests")}
            <p className="setup-lead">Your program is live. Add a guest list now, or let guests join as they order.</p>
            <label>Guest list (CSV)
              <input accept=".csv,text/csv" aria-describedby="csv-note" onChange={(event) => void chooseFile(event.target.files?.[0])} type="file" />
              <small id="csv-note">Needs a <code>member_id</code> column. Optional: <code>display_name</code>, <code>email</code>, <code>phone</code>, <code>marketing_consent</code>. Balances are not imported.</small>
            </label>
            <div className="setup-actions">
              <CommandButton onClick={() => go("done")} type="button" variant="text">Skip for now</CommandButton>
              <CommandButton disabled={busy || !csv} type="submit">{busy ? "Adding guests" : "Add guests"}</CommandButton>
            </div>
          </form>
        ) : null}

        {step === "done" ? (
          <>
            {title(`${snapshot.program.name} is ready`)}
            <p className="setup-lead">{importNote || "No guests yet. They appear here after their first order."}</p>
            <p className="setup-note">Next, a developer connects your ordering system or POS. Until then, real orders do not earn rewards.</p>
            <ConnectAi />
            {actions(undefined, <CommandButton onClick={onClose}>Open dashboard<ArrowRight size={16} /></CommandButton>)}
          </>
        ) : null}

        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </main>
  );
}
