import { useMemo, useState } from "react";
import { ArrowRight, Plug, Upload } from "lucide-react";
import { formatDate, formatNumber, memberName } from "../format.js";
import type { AdminSnapshot, LedgerEntry } from "../types.js";
import { summarizeHome, type AttentionKind, type HomeSummary } from "./home-summary.js";

const ROWS_SHOWN = 6;

const kindLabels: Record<AttentionKind, string> = {
  quiet: "Gone quiet",
  "one-away": "Almost there",
  "reward-ready": "Reward waiting"
};

const plural = (count: number, one: string, many: string) => `${formatNumber(count)} ${count === 1 ? one : many}`;

function greeting(at: Date): string {
  const hour = at.getHours();
  if (hour >= 5 && hour < 12) return "Good morning";
  return hour >= 12 && hour < 18 ? "Good afternoon" : "Good evening";
}

function Headline({ summary }: { summary: HomeSummary }) {
  const { week, counts } = summary;
  const visits = week.visits === 0
    ? "No visits in the last 7 days."
    : `${plural(week.guests, "guest", "guests")} visited in the last 7 days, and ${formatNumber(week.returning)} had been before.`;
  const next = counts["one-away"] > 0
    ? `${plural(counts["one-away"], "guest is", "guests are")} one visit from a reward.`
    : summary.attention.length > 0
      ? `${plural(summary.attention.length, "guest is", "guests are")} worth a look.`
      : "Nobody needs a nudge right now.";
  return <p className="home-lead">{visits} <strong>{next}</strong></p>;
}

function WorthALook({ summary, onOpenGuest }: { summary: HomeSummary; onOpenGuest: (memberId: string) => void }) {
  const [all, setAll] = useState(false);
  const shown = all ? summary.attention : summary.attention.slice(0, ROWS_SHOWN);
  return (
    <section aria-labelledby="worth-a-look" className="home-card">
      <h2 id="worth-a-look">Worth a look</h2>
      <p className="home-note">Guests a message or a hello could bring back.</p>
      {shown.length === 0 ? <p className="home-empty">All good. Guests show up here when they go quiet, get close to a reward, or forget to use one.</p> : (
        <ul className="home-guests">
          {shown.map((item) => (
            <li key={item.memberId}>
              <button onClick={() => onOpenGuest(item.memberId)} type="button">
                <span><strong>{item.name}</strong><span>{item.reason}</span></span>
                <em className={`home-tag ${item.kind}`}>{kindLabels[item.kind]}</em>
                <ArrowRight aria-hidden="true" size={16} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {summary.attention.length > ROWS_SHOWN ? (
        <button className="home-link" onClick={() => setAll(!all)} type="button">{all ? "Show fewer" : `Show all ${summary.attention.length}`}</button>
      ) : null}
    </section>
  );
}

function change({ visits, previousVisits }: HomeSummary["week"]): string {
  if (visits === previousVisits) return "Same as the week before.";
  return `${plural(Math.abs(visits - previousVisits), "visit", "visits")} ${visits > previousVisits ? "more" : "fewer"} than the week before.`;
}

function ComingBack({ summary }: { summary: HomeSummary }) {
  const most = Math.max(...summary.weeks.map(({ first, returning }) => first + returning), 1);
  return (
    <section aria-labelledby="coming-back" className="home-card">
      <div className="home-card-heading">
        <h2 id="coming-back">Are guests coming back?</h2>
        <ul aria-hidden="true" className="home-legend"><li className="returning">Return visit</li><li className="first">First visit</li></ul>
      </div>
      <p className="home-note">{plural(summary.week.visits, "visit", "visits")} in the last 7 days. {change(summary.week)}</p>
      <ol className="home-weeks">
        {summary.weeks.map(({ startsAt, first, returning }, index) => {
          const label = index === summary.weeks.length - 1 ? "Last 7 days" : formatDate(startsAt).replace(/, \d{4}$/, "");
          return (
            <li key={startsAt}>
              <span className="visually-hidden">{label}: {returning} return, {first} first</span>
              <div aria-hidden="true">
                <b>{first + returning}</b>
                {first > 0 ? <i className="first" style={{ height: `${(first / most) * 100}%` }} /> : null}
                {returning > 0 ? <i className="returning" style={{ height: `${(returning / most) * 100}%` }} /> : null}
              </div>
              <span aria-hidden="true">{label}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function describeEntry({ operation, amount, unit = "points" }: LedgerEntry): string {
  const size = Math.abs(amount);
  const value = `${formatNumber(size)} ${size === 1 ? unit.replace(/s$/, "") : unit}`;
  if (operation === "accrual") return `earned ${value}`;
  if (operation === "redemption") return `spent ${value} on a reward`;
  if (operation === "expiration") return `had ${value} expire`;
  return amount < 0 ? `had ${value} taken back` : `was given ${value}`;
}

/** A finished stamp card is stored as a negative adjustment; owners know it as a reward earned. */
function isCardReset({ adjustment_id, amount }: LedgerEntry): boolean {
  return amount < 0 && /^stamp-.+-reset$/.test(adjustment_id ?? "");
}

function Lately({ snapshot, onOpenGuest }: { snapshot: AdminSnapshot; onOpenGuest: (memberId: string) => void }) {
  const names = new Map(snapshot.members.map(({ member }) => [member.member_id, memberName(member.attributes, member.member_id)]));
  return (
    <section aria-labelledby="lately" className="home-card">
      <h2 id="lately">Lately</h2>
      <ul className="home-lately">
        {snapshot.ledger.slice(0, 6).map((entry) => (
          <li key={entry.entry_id}>
            <span>
              <button onClick={() => onOpenGuest(entry.member_id)} type="button">{names.get(entry.member_id) ?? entry.member_id}</button>{" "}
              {isCardReset(entry) ? "filled a card and earned a reward" : describeEntry(entry)}
            </span>
            <time dateTime={entry.occurred_at}>{formatDate(entry.occurred_at, true)}</time>
          </li>
        ))}
      </ul>
    </section>
  );
}

function FirstSteps({ canImport, onAddGuests, onConnect }: { canImport: boolean; onAddGuests: () => void; onConnect: () => void }) {
  return (
    <section aria-labelledby="first-steps" className="home-card home-first-steps">
      <h2 id="first-steps">Get your first guest in</h2>
      <p className="home-note">Your program is ready. It starts filling in once orders arrive.</p>
      <div>
        <button className="home-primary" onClick={onConnect} type="button"><Plug aria-hidden="true" size={17} />Connect your ordering system</button>
        {canImport ? <button className="home-secondary" onClick={onAddGuests} type="button"><Upload aria-hidden="true" size={17} />Add guests from a file</button> : null}
      </div>
    </section>
  );
}

export function OwnerHome({ snapshot, programName, canImport, onOpenGuest, onAddGuests, onConnect }: {
  snapshot: AdminSnapshot;
  programName: string;
  canImport: boolean;
  onOpenGuest: (memberId: string) => void;
  onAddGuests: () => void;
  onConnect: () => void;
}) {
  const at = useMemo(() => new Date(snapshot.generated_at), [snapshot.generated_at]);
  const summary = useMemo(() => summarizeHome(snapshot, at), [snapshot, at]);
  const empty = snapshot.members.length === 0;
  return (
    <div className="home">
      <header>
        <p className="home-date">{new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric" }).format(at)}</p>
        <h1>{greeting(at)}, {programName.replace(/ (Loyalty|Rewards)( Program)?$/, "")}</h1>
        {empty ? <p className="home-lead">No guests yet. <strong>Two ways to start are below.</strong></p> : <Headline summary={summary} />}
      </header>
      {empty ? <FirstSteps canImport={canImport} onAddGuests={onAddGuests} onConnect={onConnect} /> : (
        <div className="home-grid">
          <WorthALook onOpenGuest={onOpenGuest} summary={summary} />
          <ComingBack summary={summary} />
          <Lately onOpenGuest={onOpenGuest} snapshot={snapshot} />
        </div>
      )}
    </div>
  );
}
