import { useMemo, useState } from "react";
import { messageOf } from "../admin-api.js";
import { overviewGuests } from "../guests/guest-overview.js";
import { kindLabels, type AttentionKind } from "../home/home-summary.js";
import type { AdminSnapshot } from "../types.js";
import { CustomCampaign } from "./CustomCampaign.js";
import { GiftReward } from "./GiftReward.js";
import { GivenRewards } from "./GivenRewards.js";
import { WriteToGuests } from "./WriteToGuests.js";
import { outreachGroups, type OutreachGroup } from "./outreach.js";
import type { RunWrite } from "./run-write.js";

function Lead({ groups, members }: { groups: OutreachGroup[]; members: number }) {
  if (members === 0) return <p className="home-lead">No guests yet. <strong>People to write to show up here after their first orders.</strong></p>;
  const total = groups.reduce((sum, { guests }) => sum + guests.length, 0);
  if (total === 0) return <p className="home-lead">Nobody needs a nudge right now. <strong>Check back in a few days.</strong></p>;
  const reachable = groups.reduce((sum, group) => sum + group.reachable.length, 0);
  return (
    <p className="home-lead">
      {total} {total === 1 ? "guest" : "guests"} could use a nudge.{" "}
      <strong>{reachable === 0 ? "None of them has agreed to emails yet." : `You can email ${reachable} of them.`}</strong>
    </p>
  );
}

export function Marketing({ snapshot, restaurant, onChanged, onOpenGuest }: {
  snapshot: AdminSnapshot;
  restaurant: string;
  onChanged: () => Promise<void>;
  onOpenGuest: (memberId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [picked, setPicked] = useState<AttentionKind>();
  const at = useMemo(() => new Date(snapshot.generated_at), [snapshot.generated_at]);
  const groups = useMemo(() => outreachGroups(overviewGuests(snapshot, at)), [snapshot, at]);
  const group = groups.find(({ kind }) => kind === picked) ?? groups[0];

  const runWrite: RunWrite = async (action, success) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await action();
      setNotice(typeof success === "string" ? success : success(result));
      await onChanged();
      return true;
    } catch (cause) {
      setError(messageOf(cause, "That did not work. Try again."));
      // Part of the change may have gone through, so show what is true now.
      await onChanged().catch(() => undefined);
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="home marketing">
      <header>
        <h1>Marketing</h1>
        <Lead groups={groups} members={snapshot.members.length} />
      </header>
      {error ? <p className="marketing-notice failed" role="alert">{error}</p> : null}
      {notice ? <p className="marketing-notice" role="status">{notice}</p> : null}
      {group ? (
        <>
          <div aria-label="Who to write to" className="guests-filters marketing-groups" role="group">
            {groups.map(({ kind, guests }) => (
              <button aria-pressed={kind === group.kind} key={kind} onClick={() => setPicked(kind)} type="button">{kindLabels[kind]} <b>{guests.length}</b></button>
            ))}
          </div>
          <WriteToGuests group={group} key={group.kind} onOpenGuest={onOpenGuest} restaurant={restaurant}>
            {group.kind === "quiet" && snapshot.program.rewards.length > 0 ? <GiftReward busy={busy} group={group} runWrite={runWrite} snapshot={snapshot} /> : null}
          </WriteToGuests>
        </>
      ) : null}
      <GivenRewards busy={busy} runWrite={runWrite} snapshot={snapshot} />
      <CustomCampaign busy={busy} runWrite={runWrite} snapshot={snapshot} />
    </div>
  );
}
