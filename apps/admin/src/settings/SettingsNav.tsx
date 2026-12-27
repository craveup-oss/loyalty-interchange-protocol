import { Fragment, type MouseEvent, type ReactNode } from "react";
import { problemsHeading, stateWord, type SettingsOverview } from "./overview.js";
import { sectionCardId } from "./section-focus.js";
import { searchWithSection } from "./section-url.js";
import type { SettingsTone } from "./types.js";

/** Opens a section, or the overview when given nothing. */
export type Open = (id: string | undefined) => void;

function Dot({ tone }: { tone: SettingsTone }) {
  return <span className={`settings-dot ${tone}`}><span className="visually-hidden">{stateWord(tone)}:</span></span>;
}

/** A real link, so a section opens in a new tab too; a plain click stays on the page. */
export function SectionLink({ id, open, className, current, domId, children }: {
  id: string | undefined;
  open: Open;
  className?: string;
  current?: boolean;
  /** An id for the link itself, so focus can come back to it. */
  domId?: string;
  children: ReactNode;
}) {
  function follow(event: MouseEvent) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    open(id);
  }
  return (
    <a
      aria-current={current ? "page" : undefined}
      className={className}
      href={searchWithSection(window.location.search, id ?? "overview")}
      id={domId}
      onClick={follow}
    >
      {children}
    </a>
  );
}

export function Overview({ overview, open }: { overview: SettingsOverview; open: Open }) {
  return (
    <div className="settings-overview">
      {overview.groups.map((group) => (
        <section aria-label={group.label} key={group.label}>
          <h2 className="settings-group">{group.label}</h2>
          <ul className="settings-cards">
            {group.sections.map((section) => (
              <li key={section.id}>
                <SectionLink className="settings-link-card" domId={sectionCardId(section.id)} id={section.id} open={open}>
                  <span className="settings-card-top">
                    <strong>{section.label}</strong>
                    <span className={`settings-state ${section.status.tone}`}>{stateWord(section.status.tone)}</span>
                  </span>
                  <span className="settings-card-main">{section.status.main}</span>
                  {section.status.quiet ? <span className="settings-card-quiet">{section.status.quiet}</span> : null}
                </SectionLink>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function SectionList({ overview, current, open }: { overview: SettingsOverview; current: string; open: Open }) {
  return (
    <nav aria-label="Settings sections" className="settings-list">
      <SectionLink id={undefined} open={open}>Overview</SectionLink>
      {overview.groups.map((group) => (
        <Fragment key={group.label}>
          <p>{group.label}</p>
          {group.sections.map((section) => (
            <SectionLink current={section.id === current} id={section.id} key={section.id} open={open}>
              <Dot tone={section.status.tone} />
              <span><strong>{section.label}</strong><small>{section.note}</small></span>
            </SectionLink>
          ))}
        </Fragment>
      ))}
    </nav>
  );
}

/** What needs the owner's attention, above everything else on the page. */
export function Problems({ overview, currentId, open }: { overview: SettingsOverview; currentId: string | undefined; open: Open }) {
  if (overview.problems.length === 0) return null;
  return (
    <section aria-labelledby="settings-problems" className="settings-problems">
      <h2 id="settings-problems">{problemsHeading(overview.problems.length)}</h2>
      <ul>
        {overview.problems.map((problem) => (
          <li key={problem.id}>
            <span><strong>{problem.label}.</strong> {problem.message} {problem.fix}</span>
            {problem.id === currentId ? null : <SectionLink id={problem.id} open={open}>Open {problem.label}</SectionLink>}
          </li>
        ))}
      </ul>
    </section>
  );
}
