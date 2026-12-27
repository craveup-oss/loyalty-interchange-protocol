import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Copy, X } from "lucide-react";
import { adminWrite, messageOf } from "../admin-api.js";
import { formatDate, formatNumber, percentage } from "../format.js";
import { IconButton } from "../components/ui/index.js";
import type { AdminSnapshot } from "../types.js";
import { GuestProgress } from "./GuestProgress.js";
import { daysSince, guestAdvice, type GuestOverview } from "./guest-overview.js";
import { amountOf, describeEntry } from "./ledger-words.js";

const ENTRIES_SHOWN = 6;

function consentNote({ marketingConsent, member }: GuestOverview): string {
  if (member.member.status === "closed") return "Closed accounts get no marketing messages.";
  if (marketingConsent === undefined) return "No marketing permission on record. Ask before sending offers.";
  return marketingConsent ? "Agreed to marketing messages." : "No permission for marketing messages.";
}

function Permission({ guest, onChanged }: { guest: GuestOverview; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { member_id: memberId, status } = guest.member.member;
  const agreed = guest.marketingConsent === true;

  async function change() {
    setBusy(true);
    setError("");
    try {
      await adminWrite("/admin/api/v1/members/consent", "POST", { member_id: memberId, marketing: !agreed });
      await onChanged();
    } catch (cause) {
      setError(messageOf(cause, "That was not saved. Try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="guest-permission">
      <p role="status">{consentNote(guest)}</p>
      {status === "closed" ? null : <button className="home-link" disabled={busy} onClick={() => void change()} type="button">{agreed ? "Stop marketing" : "Guest said yes"}</button>}
      {error ? <p className="guest-error" role="alert">{error}</p> : null}
    </div>
  );
}

function Contact({ guest }: { guest: GuestOverview }) {
  const [copied, setCopied] = useState<"yes" | "failed">();
  if (!guest.email) return <p className="guest-note">No email on record.</p>;
  const email = guest.email;
  async function copy() {
    try {
      await navigator.clipboard.writeText(email);
      setCopied("yes");
    } catch {
      setCopied("failed");
    }
  }
  return (
    <div className="guest-contact">
      <button className="home-secondary" onClick={() => void copy()} type="button">
        {copied === "yes" ? <Check aria-hidden="true" size={16} /> : <Copy aria-hidden="true" size={16} />}{copied === "yes" ? "Email copied" : "Copy email"}
      </button>
      {copied === "failed" ? <p className="guest-note" role="status">Could not copy. The address is {email}</p> : null}
    </div>
  );
}

function Tier({ guest, snapshot }: { guest: GuestOverview; snapshot: AdminSnapshot }) {
  const progress = guest.member.tier_progress;
  if (!progress) return null;
  const nameOf = (id: string | undefined) => snapshot.program.tiers.find(({ tier_id }) => tier_id === id)?.name ?? id ?? "";
  return (
    <section>
      <h3>{nameOf(progress.current_tier_id)} tier</h3>
      <span className="guest-progress large">
        <span aria-hidden="true" className="bar"><i style={{ width: `${progress.progress_bps / 100}%` }} /></span>
        <span>{progress.is_top_tier ? "Top tier" : `${formatNumber(progress.remaining_to_next ?? 0)} to ${nameOf(progress.next_tier_id)} (${percentage(progress.progress_bps)})`}</span>
      </span>
      <p className="guest-note">{formatNumber(progress.current_amount)} counted toward tiers.</p>
    </section>
  );
}

export function GuestDetail({ guest, snapshot, at, onChanged, onClose }: {
  guest: GuestOverview;
  snapshot: AdminSnapshot;
  at: Date;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [all, setAll] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const { member } = guest;
  const { member_id: memberId } = member.member;
  const advice = guestAdvice(guest, at);
  const entries = snapshot.ledger.filter((entry) => entry.member_id === memberId);
  const balances = member.balances ?? [member.balance];
  useEffect(() => { heading.current?.focus(); }, []);

  return (
    <aside aria-label="Member details" className="guest-detail" onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}>
      <button className="home-link guest-back" onClick={onClose} type="button"><ArrowLeft aria-hidden="true" size={16} />All members</button>
      <header>
        <div><h2 ref={heading} tabIndex={-1}>{guest.name}</h2><p className="guest-note">{guest.email ?? memberId}</p></div>
        <IconButton className="guest-close" label="Close member details" onClick={onClose}><X size={18} /></IconButton>
      </header>

      <div className={`guest-advice ${advice.tone ?? ""}`}><strong>{advice.title}</strong><p>{advice.detail}</p></div>
      {guest.next ? <div className="guest-card"><GuestProgress have={guest.next.have} large={guest.next.name} need={guest.next.need} unit={member.balance.unit} /></div> : null}
      <Contact guest={guest} />
      <Permission guest={guest} onChanged={onChanged} />

      <dl className="guest-facts">
        <div><dt>Visits</dt><dd>{formatNumber(guest.visits)}</dd></div>
        <div><dt>Last visit</dt><dd>{guest.lastVisitAt ? daysSince(guest.lastVisitAt, at) : "None yet"}</dd></div>
        <div><dt>Usually comes</dt><dd>{guest.usualGapDays ? `Every ${guest.usualGapDays === 1 ? "day" : `${guest.usualGapDays} days`}` : "Too early to say"}</dd></div>
        <div><dt>Joined</dt><dd>{formatDate(member.member.joined_at)}</dd></div>
        {balances.map((balance) => (
          <div key={balance.account_id}><dt>Has now</dt><dd>{amountOf(balance.available, balance.unit)}{balance.reserved ? `, ${formatNumber(balance.reserved)} held` : ""}</dd></div>
        ))}
        {member.expiring_balances.map((balance) => (
          <div key={`${balance.unit}:${balance.expires_at}`}><dt>Expires {formatDate(balance.expires_at)}</dt><dd>{amountOf(balance.amount, balance.unit)}</dd></div>
        ))}
      </dl>

      <Tier guest={guest} snapshot={snapshot} />

      <section>
        <h3>History</h3>
        {entries.length === 0 ? <p className="guest-note">Nothing yet.</p> : (
          <ul className="guest-history">
            {(all ? entries : entries.slice(0, ENTRIES_SHOWN)).map((entry) => {
              const words = describeEntry(entry);
              return <li key={entry.entry_id}><span>{words.charAt(0).toUpperCase() + words.slice(1)}</span><time dateTime={entry.occurred_at}>{formatDate(entry.occurred_at)}</time></li>;
            })}
          </ul>
        )}
        {entries.length > ENTRIES_SHOWN ? <button className="home-link" onClick={() => setAll(!all)} type="button">{all ? "Show fewer" : `Show all ${entries.length}`}</button> : null}
      </section>
    </aside>
  );
}
