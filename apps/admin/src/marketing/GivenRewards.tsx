import { adminWrite } from "../admin-api.js";
import { formatDate, formatNumber } from "../format.js";
import { formatMoney } from "../setup/program-form.js";
import type { AdminSnapshot } from "../types.js";
import { campaignResults, type CampaignResult, type CampaignRun } from "./outreach.js";
import type { RunWrite } from "./run-write.js";

function statusWords({ status, last_run_at: ranAt, starts_at: startsAt }: CampaignResult["campaign"]): string {
  if (status === "completed") return ranAt ? `Given ${formatDate(ranAt)}` : "Given";
  if (status === "scheduled") return startsAt ? `Goes out ${formatDate(startsAt)} at ${formatDate(startsAt, true).split(", ").at(-1)}` : "Scheduled";
  return { active: "Ready to give", draft: "Draft", paused: "Paused", expired: "Ended" }[status];
}

function Outcome({ got, used, back, heldBack, conversions, value, currency }: CampaignResult) {
  if (got + heldBack + conversions === 0) return <p className="home-note">Nobody has received this yet.</p>;
  const facts: Array<[number | string, string]> = [
    [formatNumber(got), "got it"], [formatNumber(used), "used it"], [formatNumber(back), "ordered since"],
    ...(heldBack ? [[formatNumber(heldBack), "left out to compare"] as [string, string]] : []),
    ...(conversions ? [[formatNumber(conversions), `tracked ${conversions === 1 ? "event" : "events"}${value ? `, ${formatMoney(value, currency)}` : ""}`] as [string, string]] : [])
  ];
  return <ul className="marketing-facts">{facts.map(([amount, words]) => <li key={words}><b>{amount}</b> {words}</li>)}</ul>;
}

export function GivenRewards({ snapshot, busy, runWrite }: { snapshot: AdminSnapshot; busy: boolean; runWrite: RunWrite }) {
  const results = campaignResults(snapshot);
  if (results.length === 0) return null;

  const setStatus = (campaignId: string, status: "active" | "paused") => runWrite(
    () => adminWrite("/admin/api/v1/campaigns/status", "POST", { campaign_id: campaignId, status }),
    status === "active" ? "Ready to give. Press Give now when you want it to go out." : "Paused. Nobody gets this until you turn it on again."
  );

  async function giveNow({ campaign, reward, audience }: CampaignResult) {
    const { estimated_size: size } = await adminWrite<{ estimated_size: number }>("/admin/api/v1/segments/preview", "POST", { segment_id: campaign.segment_id, sample_size: 1 });
    if (!window.confirm(`Give ${reward} to ${audience}? ${formatNumber(size)} ${size === 1 ? "guest matches" : "guests match"} right now.${campaign.holdout_percent ? ` About ${campaign.holdout_percent}% are left out to compare.` : ""}`)) return "Nothing was given.";
    const { issued, failed } = await adminWrite<CampaignRun>("/admin/api/v1/campaigns/run", "POST", { campaign_id: campaign.campaign_id });
    return `${formatNumber(issued)} ${issued === 1 ? "guest" : "guests"} got ${reward}.${failed ? ` ${failed} did not.` : ""} No message was sent.`;
  }

  // A campaign keeps its reward in the program, so finished ones need a way out.
  async function remove({ campaign }: CampaignResult) {
    if (!window.confirm(`Remove ${campaign.name}? Its results disappear from this page. Rewards guests already used do not change.`)) return "Nothing was removed.";
    await adminWrite("/admin/api/v1/campaigns/delete", "POST", { campaign_id: campaign.campaign_id });
    // A gift makes its own audience under the same id. Another campaign may have picked it since.
    const shared = results.some(({ campaign: other }) => other.campaign_id !== campaign.campaign_id && other.segment_id === campaign.segment_id);
    if (campaign.segment_id === campaign.campaign_id && !shared) await adminWrite("/admin/api/v1/segments/delete", "POST", { segment_id: campaign.segment_id });
    return `${campaign.name} removed.`;
  }

  return (
    <section aria-labelledby="given" className="home-card">
      <h2 id="given">Did it work?</h2>
      <p className="home-note">Rewards you gave, and what guests did next.</p>
      <ul className="marketing-results">
        {results.map((result) => {
          const { campaign, audience, reward } = result;
          return (
            <li key={campaign.campaign_id}>
              <div><strong>{campaign.name}</strong><span>{statusWords(campaign)} · {reward} · {audience}</span></div>
              <Outcome {...result} />
              <div className="marketing-actions">
                {campaign.status === "active" || campaign.status === "scheduled" ? <>
                  <button className="home-secondary" disabled={busy} onClick={() => void runWrite(() => giveNow(result), (words) => words)} type="button">Give now</button>
                  <button className="home-link" disabled={busy} onClick={() => void setStatus(campaign.campaign_id, "paused")} type="button">Pause</button>
                </> : null}
                {campaign.status === "draft" || campaign.status === "paused" ? <button className="home-secondary" disabled={busy} onClick={() => void setStatus(campaign.campaign_id, "active")} type="button">Turn on</button> : null}
                {result.waiting === 0 && !["active", "scheduled"].includes(campaign.status) ? <button className="home-link" disabled={busy} onClick={() => void runWrite(() => remove(result), (words) => words)} type="button">Remove</button> : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
