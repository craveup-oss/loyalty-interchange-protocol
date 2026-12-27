import { useState } from "react";
import { Gift } from "lucide-react";
import { adminWrite } from "../admin-api.js";
import { formatDate } from "../format.js";
import { formatMoney } from "../setup/program-form.js";
import type { AdminSnapshot, RewardDefinition } from "../types.js";
import { canReceiveGift, type CampaignRun, type OutreachGroup } from "./outreach.js";
import type { RunWrite } from "./run-write.js";

const DAY_SECONDS = 86_400;
const newId = () => `gift-${Date.now().toString(36)}`;

function worth({ effect }: RewardDefinition): string | undefined {
  const limit = (effect.max_value ?? effect.amount) as { amount?: unknown; currency?: unknown } | undefined;
  return typeof limit?.amount === "number" && typeof limit.currency === "string" ? formatMoney(limit.amount, limit.currency) : undefined;
}

export function GiftReward({ group, snapshot, busy, runWrite }: {
  group: OutreachGroup;
  snapshot: AdminSnapshot;
  busy: boolean;
  runWrite: RunWrite;
}) {
  const { rewards } = snapshot.program;
  const [rewardId, setRewardId] = useState(rewards[0]!.reward_id);
  const [days, setDays] = useState(30);
  const [asking, setAsking] = useState(false);
  // The server gives one reward per guest and id, so a retry with the same id cannot double up.
  const [id, setId] = useState(newId);
  const reward = rewards.find(({ reward_id }) => reward_id === rewardId) ?? rewards[0]!;
  const guests = group.guests.filter(canReceiveGift);
  const value = worth(reward);
  const count = `${guests.length} ${guests.length === 1 ? "guest" : "guests"}`;

  async function give() {
    const worked = await runWrite(async () => {
      await adminWrite("/admin/api/v1/segments", "PUT", { segment_id: id, name: `Quiet guests, ${formatDate(snapshot.generated_at)}`, member_ids: guests.map(({ member }) => member.member.member_id) });
      await adminWrite("/admin/api/v1/campaigns", "PUT", { campaign_id: id, name: `${reward.name} for quiet guests`, segment_id: id, reward_id: reward.reward_id, issued_reward_ttl_seconds: days * DAY_SECONDS });
      const { failed } = await adminWrite<CampaignRun>("/admin/api/v1/campaigns/run", "POST", { campaign_id: id });
      if (failed > 0) throw new Error(`${failed} of ${count} did not get the reward. Try again to reach the rest.`);
    }, `${count} now ${guests.length === 1 ? "has" : "have"} a reward waiting: ${reward.name}. Tell them about it, because no message was sent.`);
    if (!worked) return;
    setAsking(false);
    setId(newId());
  }

  return (
    <section aria-labelledby="gift" className="home-card marketing-gift">
      <h2 id="gift">Add a small gift</h2>
      {guests.length === 0 ? <p className="home-note">Everyone here already has a reward waiting. Remind them before giving another.</p> : asking ? (
        <div className="marketing-confirm">
          <p><strong>Give {count} a reward: {reward.name}?</strong> {guests.map(({ name }) => name).join(", ")}. {value ? `Up to ${value} each. ` : ""}They have {days} days to use it, and you cannot take it back here.</p>
          <div className="marketing-actions">
            <button className="home-primary" disabled={busy} onClick={() => void give()} type="button"><Gift aria-hidden="true" size={16} />{busy ? "Giving" : `Give to ${count}`}</button>
            <button className="home-secondary" disabled={busy} onClick={() => setAsking(false)} type="button">Not now</button>
          </div>
        </div>
      ) : (
        <>
          <p className="home-note">Puts a free reward on their account, with no stamps or points needed.</p>
          <div className="marketing-row">
            <label className="marketing-field">Reward<select onChange={(event) => setRewardId(event.target.value)} value={reward.reward_id}>{rewards.map(({ reward_id, name }) => <option key={reward_id} value={reward_id}>{name}</option>)}</select></label>
            <label className="marketing-field">Good for<select onChange={(event) => setDays(Number(event.target.value))} value={days}>{[14, 30, 60].map((option) => <option key={option} value={option}>{option} days</option>)}</select></label>
            <button className="home-secondary" onClick={() => setAsking(true)} type="button"><Gift aria-hidden="true" size={16} />Give to {count}</button>
          </div>
        </>
      )}
    </section>
  );
}
