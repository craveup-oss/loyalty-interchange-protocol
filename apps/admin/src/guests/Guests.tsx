import { useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import { SearchInput } from "../components/ui/index.js";
import { kindLabels, type AttentionKind } from "../home/home-summary.js";
import { GuestImport } from "../setup/GuestImport.js";
import type { AdminSnapshot } from "../types.js";
import { GuestDetail } from "./GuestDetail.js";
import { GuestProgress } from "./GuestProgress.js";
import { daysSince, matchesGuest, overviewGuests, type GuestOverview } from "./guest-overview.js";
import { amountOf } from "./ledger-words.js";

const kinds = Object.keys(kindLabels) as AttentionKind[];

function GuestRow({ guest, at, selected, tierName, onOpen }: {
  guest: GuestOverview;
  at: Date;
  selected: boolean;
  tierName: string | undefined;
  onOpen: () => void;
}) {
  const { member, next, attention } = guest;
  const { status, member_id: memberId } = member.member;
  return (
    <tr className={selected ? "selected" : ""} onClick={onOpen}>
      <td>
        <button aria-expanded={selected} data-guest={memberId} type="button">{guest.name}</button>
        <span>{guest.email ?? memberId}{tierName ? ` · ${tierName}` : ""}</span>
      </td>
      <td>{next ? <GuestProgress have={next.have} need={next.need} unit={member.balance.unit} /> : amountOf(member.balance.available, member.balance.unit)}</td>
      <td>{guest.lastVisitAt ? daysSince(guest.lastVisitAt, at) : "No visits yet"}</td>
      <td>{status !== "active" ? <em className="home-tag">{status === "closed" ? "Closed" : "Suspended"}</em>
        : attention ? <em className={`home-tag ${attention.kind}`}>{kindLabels[attention.kind]}</em> : null}</td>
    </tr>
  );
}

export function Guests({ snapshot, canImport, initialSelectedId, onChanged }: {
  snapshot: AdminSnapshot;
  canImport: boolean;
  initialSelectedId: string | undefined;
  onChanged: () => Promise<void>;
}) {
  const [importNote, setImportNote] = useState("");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<AttentionKind>();
  const [selectedId, setSelectedId] = useState(initialSelectedId);
  const list = useRef<HTMLElement>(null);
  const at = useMemo(() => new Date(snapshot.generated_at), [snapshot.generated_at]);
  const guests = useMemo(() => overviewGuests(snapshot, at), [snapshot, at]);
  const shown = guests.filter((guest) => (!kind || guest.attention?.kind === kind) && matchesGuest(guest, query));
  const selected = guests.find(({ member }) => member.member.member_id === selectedId);
  const flagged = guests.filter(({ attention }) => attention).length;
  const countOf = (value: AttentionKind) => guests.filter(({ attention }) => attention?.kind === value).length;
  const tierNames = new Map(snapshot.program.tiers.map(({ tier_id, name }) => [tier_id, name]));

  function close() {
    const memberId = selectedId;
    setSelectedId(undefined);
    // The list is hidden behind the details on small screens, so wait for it to return.
    requestAnimationFrame(() => {
      [...list.current?.querySelectorAll<HTMLButtonElement>("[data-guest]") ?? []].find(({ dataset }) => dataset.guest === memberId)?.focus();
    });
  }

  return (
    <div className={`home guests ${selected ? "has-detail" : ""}`}>
      <header>
        <h1>Members</h1>
        <p className="home-lead">
          {guests.length === 0 ? "No members yet. They appear after their first order." : <>{guests.length} {guests.length === 1 ? "guest" : "guests"} in your program. <strong>{flagged === 0 ? "Nobody needs a nudge right now." : `${flagged} ${flagged === 1 ? "is" : "are"} worth a look.`}</strong></>}
        </p>
      </header>
      <div className="guests-layout">
        <section aria-label="Member list" className="guests-list" ref={list}>
          {guests.length > 0 ? (
            <div className="home-card guests-card">
              <div className="guests-tools">
                <SearchInput aria-label="Search members" icon={<Search aria-hidden="true" size={17} />} onChange={(event) => setQuery(event.target.value)} placeholder="Name or email" value={query} />
                <div aria-label="Show" className="guests-filters" role="group">
                  <button aria-pressed={!kind} onClick={() => setKind(undefined)} type="button">Everyone <b>{guests.length}</b></button>
                  {kinds.filter((value) => countOf(value) > 0 || kind === value).map((value) => (
                    <button aria-pressed={kind === value} key={value} onClick={() => setKind(value)} type="button">{kindLabels[value]} <b>{countOf(value)}</b></button>
                  ))}
                </div>
              </div>
              {shown.length === 0 ? (
                <p className="home-empty">No members match. <button className="home-link" onClick={() => { setQuery(""); setKind(undefined); }} type="button">Show everyone</button></p>
              ) : (
                <table>
                  <thead><tr><th>Member</th><th>Next reward</th><th>Last visit</th><th><span className="visually-hidden">Worth a look</span></th></tr></thead>
                  <tbody>
                    {shown.map((guest) => {
                      const { member_id: memberId, tier_id: tierId } = guest.member.member;
                      return <GuestRow at={at} guest={guest} key={memberId} onOpen={() => setSelectedId(memberId)} selected={memberId === selectedId} tierName={tierId ? tierNames.get(tierId) ?? tierId : undefined} />;
                    })}
                  </tbody>
                </table>
              )}
            </div>
          ) : null}
          {importNote ? <p className="program-notice" role="status">{importNote}</p> : null}
          {/* Mixing real guests into the samples would block clearing the samples. */}
          {canImport ? (
            <details className="home-card guests-import" open={guests.length === 0 || undefined}>
              <summary>Add guests from a CSV file</summary>
              <GuestImport onImported={async (note) => { await onChanged(); setImportNote(note); }} />
            </details>
          ) : null}
        </section>
        {selected ? <GuestDetail at={at} guest={selected} key={selectedId} onChanged={onChanged} onClose={close} snapshot={snapshot} /> : null}
      </div>
    </div>
  );
}
