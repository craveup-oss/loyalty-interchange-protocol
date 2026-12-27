import { useState } from "react";
import { adminWrite } from "../admin-api.js";
import { formatNumber } from "../format.js";
import { guestName } from "../home/home-summary.js";
import type { AdminSnapshot } from "../types.js";
import type { RunWrite } from "./run-write.js";

interface FormProps {
  snapshot: AdminSnapshot;
  busy: boolean;
  runWrite: RunWrite;
}

const asNumber = (value: string, least: number) => Math.max(least, Number(value) || least);

function AudienceForm({ busy, runWrite }: Omit<FormProps, "snapshot">) {
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"rules" | "list">("rules");
  const [members, setMembers] = useState("");
  const [consent, setConsent] = useState<"any" | "yes" | "no">("yes");
  const [event, setEvent] = useState("visit.completed");
  const [count, setCount] = useState(1);
  const [days, setDays] = useState(30);
  const incomplete = !name.trim() || (mode === "list" ? !members.trim() : !event.trim() && consent === "any");

  async function save() {
    const rules = {
      ...(consent === "any" ? {} : { profile: { marketing_consent: consent === "yes" } }),
      ...(event.trim() ? { event: { type: event.trim(), minimum_count: count, within_days: days } } : {})
    };
    const worked = await runWrite(() => adminWrite("/admin/api/v1/segments", "PUT", {
      name,
      ...(mode === "list" ? { member_ids: members.split(/[\n,]/).map((value) => value.trim()).filter(Boolean) } : { rules })
    }), "Audience saved. Check who is in it before you give a reward.");
    if (!worked) return;
    setName("");
    setMembers("");
  }

  return (
    <div>
      <h3>1. Choose who</h3>
      <label className="marketing-field">Audience name<input onChange={({ target }) => setName(target.value)} placeholder="Lunch regulars" value={name} /></label>
      <label className="marketing-field">Pick guests by<select onChange={({ target }) => setMode(target.value as "rules" | "list")} value={mode}><option value="rules">Rules</option><option value="list">A list of member IDs</option></select></label>
      {mode === "list" ? (
        <label className="marketing-field">Member IDs<textarea onChange={({ target }) => setMembers(target.value)} placeholder={"member-001\nmember-002"} rows={4} value={members} /></label>
      ) : <>
        <label className="marketing-field">Marketing permission<select onChange={({ target }) => setConsent(target.value as "any" | "yes" | "no")} value={consent}><option value="yes">Said yes</option><option value="no">Not given</option><option value="any">Either</option></select></label>
        <label className="marketing-field">Did this<input onChange={({ target }) => setEvent(target.value)} placeholder="purchase.completed" value={event} /><small>An event name your ordering system sends.</small></label>
        <div className="marketing-row">
          <label className="marketing-field">At least this many times<input min={1} onChange={({ target }) => setCount(asNumber(target.value, 1))} type="number" value={count} /></label>
          <label className="marketing-field">In the last days<input min={1} onChange={({ target }) => setDays(asNumber(target.value, 1))} type="number" value={days} /></label>
        </div>
      </>}
      <button className="home-secondary" disabled={busy || incomplete} onClick={() => void save()} type="button">Save audience</button>
    </div>
  );
}

function SavedAudiences({ snapshot, busy, runWrite }: FormProps) {
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const names = new Map(snapshot.members.map(({ member }) => [member.member_id, guestName(member, snapshot)]));

  const preview = (segmentId: string) => runWrite(async () => {
    const { estimated_size: size, sample_member_ids: sample } = await adminWrite<{ estimated_size: number; sample_member_ids: string[] }>(
      "/admin/api/v1/segments/preview", "POST", { segment_id: segmentId, sample_size: 8 });
    const shown = sample.map((id) => names.get(id) ?? id).join(", ");
    setPreviews((current) => ({ ...current, [segmentId]: size === 0 ? "Nobody matches right now." : `${formatNumber(size)} ${size === 1 ? "guest" : "guests"}: ${shown}${size > sample.length ? ", and more" : ""}` }));
  }, "");

  if (snapshot.campaigns.segments.length === 0) return null;
  return (
    <div className="marketing-audiences">
      <h3>Saved audiences</h3>
      <ul>
        {snapshot.campaigns.segments.map(({ segment_id: id, name, mode, member_ids: members }) => (
          <li key={id}>
            <span><strong>{name}</strong> <span>{mode === "dynamic" ? "By rules" : `${members.length} picked`}</span></span>
            <button className="home-link" disabled={busy} onClick={() => void preview(id)} type="button">See who</button>
            {previews[id] ? <p role="status">{previews[id]}</p> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function RewardForm({ snapshot, busy, runWrite }: FormProps) {
  const { segments } = snapshot.campaigns;
  const { rewards } = snapshot.program;
  const [name, setName] = useState("");
  const [pickedSegment, setSegment] = useState("");
  const [pickedReward, setReward] = useState("");
  const [holdout, setHoldout] = useState(0);
  const [window, setWindow] = useState(7);
  const [startsAt, setStartsAt] = useState("");
  const segment = pickedSegment || segments[0]?.segment_id || "";
  const reward = pickedReward || rewards[0]?.reward_id || "";

  async function save() {
    const worked = await runWrite(() => adminWrite("/admin/api/v1/campaigns", "PUT", {
      name, segment_id: segment, reward_id: reward, holdout_percent: holdout, attribution_window_days: window,
      ...(startsAt ? { starts_at: new Date(startsAt).toISOString() } : {})
    }), startsAt && Date.parse(startsAt) > Date.now()
      ? "Scheduled. The reward goes out by itself at that time."
      : "Draft saved under Did it work? Turn it on there when you are ready.");
    if (!worked) return;
    setName("");
    setStartsAt("");
  }

  return (
    <div>
      <h3>2. Choose the reward</h3>
      <label className="marketing-field">Campaign name<input onChange={({ target }) => setName(target.value)} placeholder="Return visit reward" value={name} /></label>
      <label className="marketing-field">Audience<select onChange={({ target }) => setSegment(target.value)} value={segment}>{segments.length === 0 ? <option value="">Save an audience first</option> : null}{segments.map(({ segment_id, name: label }) => <option key={segment_id} value={segment_id}>{label}</option>)}</select></label>
      <label className="marketing-field">Reward<select onChange={({ target }) => setReward(target.value)} value={reward}>{rewards.map(({ reward_id, name: label }) => <option key={reward_id} value={reward_id}>{label}</option>)}</select></label>
      <div className="marketing-row">
        <label className="marketing-field">Leave out to compare (%)<input max={90} min={0} onChange={({ target }) => setHoldout(Math.min(90, asNumber(target.value, 0)))} type="number" value={holdout} /></label>
        <label className="marketing-field">Count results for (days)<input max={90} min={1} onChange={({ target }) => setWindow(Math.min(90, asNumber(target.value, 1)))} type="number" value={window} /></label>
      </div>
      <label className="marketing-field">Give it on<input onChange={({ target }) => setStartsAt(target.value)} type="datetime-local" value={startsAt} /><small>Leave empty to give it yourself.</small></label>
      <button className="home-secondary" disabled={busy || !name.trim() || !segment || !reward} onClick={() => void save()} type="button">Save campaign</button>
    </div>
  );
}

export function CustomCampaign(props: FormProps) {
  const { profiles, events } = props.snapshot.customer_data;
  const agreed = profiles.filter(({ consent }) => consent.marketing).length;
  return (
    <details className="home-card marketing-custom">
      <summary>Build your own campaign</summary>
      <p className="home-note">Choose guests by rules, schedule a reward, or leave some guests out to compare. {formatNumber(agreed)} of {formatNumber(profiles.length)} guest profiles allow marketing, and your ordering system has sent {formatNumber(events.length)} {events.length === 1 ? "event" : "events"}.</p>
      <div className="home-grid">
        <AudienceForm busy={props.busy} runWrite={props.runWrite} />
        <RewardForm {...props} />
        <SavedAudiences {...props} />
      </div>
    </details>
  );
}
