import { Fragment } from "react";
import { ExternalLink } from "lucide-react";
import { SettingsCard } from "../controls.js";
import { Copyable } from "./Copyable.js";
import type { GooglePrepared, GuidePart } from "./google.js";

/** A paragraph of the guide. The address to register gets its own line with Copy. */
function Paragraph({ text, address }: { text: string; address: string }) {
  const at = text.indexOf(address);
  if (at < 0) return <p>{text}</p>;
  return (
    <>
      <p>{text.slice(0, at).trim()}</p>
      <Copyable label="redirect address" value={address} />
    </>
  );
}

function Part({ part, address }: { part: GuidePart; address: string }) {
  return (
    <>
      <strong>{part.title}</strong>
      {part.body.map((text) => <Paragraph address={address} key={text} text={text} />)}
      {part.link ? (
        <a className="settings-out" href={part.link.url} rel="noreferrer" target="_blank">
          {part.link.label}<span className="visually-hidden"> (opens in a new tab)</span><ExternalLink aria-hidden="true" size={14} />
        </a>
      ) : null}
    </>
  );
}

function Steps({ parts, address }: { parts: GuidePart[]; address: string }) {
  return <ol className="google-steps">{parts.map((part) => <li key={part.title}><Part address={address} part={part} /></li>)}</ol>;
}

function GuideBody({ guide, address }: { guide: NonNullable<GooglePrepared["guide"]>; address: string }) {
  return (
    <>
      <Steps address={address} parts={guide.steps} />
      <details className="google-more">
        <summary>{guide.other_way.title}</summary>
        <p>{guide.other_way.intro}</p>
        <Steps address={address} parts={guide.other_way.steps} />
      </details>
      <details className="google-more">
        <summary>Good to know</summary>
        {guide.notes.map((note) => <Fragment key={note.title}><Part address={address} part={note} /></Fragment>)}
      </details>
    </>
  );
}

/** The steps at Google: open while nothing is set up, folded away afterwards. */
export function SetupSteps({ prepared, folded }: { prepared: GooglePrepared | undefined; folded: boolean }) {
  if (!prepared?.guide || !prepared.address.ok) return null;
  const body = <GuideBody address={prepared.address.uri} guide={prepared.guide} />;
  if (!folded) {
    return (
      <SettingsCard title="Register OpenRegulars with Google">
        <p className="google-text">
          Google asks every restaurant to register its own copy. You do this once, on Google's pages, and it only works for you.
        </p>
        {body}
      </SettingsCard>
    );
  }
  return <SettingsCard><details className="google-more first"><summary>Setup steps at Google</summary>{body}</details></SettingsCard>;
}
