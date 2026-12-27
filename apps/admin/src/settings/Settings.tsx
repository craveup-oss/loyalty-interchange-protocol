import { Fragment, useCallback, useEffect, useMemo, useReducer, useState, type MouseEvent, type ReactNode } from "react";
import { Settings as SettingsIcon } from "lucide-react";
import { messageOf } from "../admin-api.js";
import type { AdminBootstrap, AdminSnapshot } from "../types.js";
import { ABOUT_SECTION_ID, needsOpeningRecorded } from "./about.js";
import { SettingsCanEdit, SettingsTyping } from "./page-context.js";
import { problemsHeading, settingsOverview, stateWord, type OverviewSection, type SettingsOverview } from "./overview.js";
import { initialPageSave, pageSaveLabel, pageSaveReducer, type PageSaveStep } from "./page-save.js";
import { settingsRegistry } from "./registry.js";
import { searchWithSection, sectionFromSearch, showSectionInAddress } from "./section-url.js";
import { loadSettings, runSectionAction, saveSection } from "./settings-api.js";
import type { SectionChange, SectionView, SettingsEntry, SettingsTone, SettingsView } from "./types.js";

type Open = (id: string | undefined) => void;

function Dot({ tone }: { tone: SettingsTone }) {
  return <span className={`settings-dot ${tone}`}><span className="visually-hidden">{stateWord(tone)}:</span></span>;
}

/** A real link, so a section opens in a new tab too; a plain click stays on the page. */
function SectionLink({ id, open, className, current, children }: {
  id: string | undefined;
  open: Open;
  className?: string;
  current?: boolean;
  children: ReactNode;
}) {
  function follow(event: MouseEvent) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    open(id);
  }
  return (
    <a aria-current={current ? "page" : undefined} className={className} href={searchWithSection(window.location.search, id ?? "overview")} onClick={follow}>
      {children}
    </a>
  );
}

function Overview({ overview, open }: { overview: SettingsOverview; open: Open }) {
  return (
    <div className="settings-overview">
      {overview.groups.map((group) => (
        <section aria-label={group.label} key={group.label}>
          <h2 className="settings-group">{group.label}</h2>
          <ul className="settings-cards">
            {group.sections.map((section) => (
              <li key={section.id}>
                <SectionLink className="settings-link-card" id={section.id} open={open}>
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

function SectionList({ overview, current, open }: { overview: SettingsOverview; current: string; open: Open }) {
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

function OpenSection({ entry, settings, snapshot, bootstrap, onSection, onSave }: {
  entry: SettingsEntry;
  settings: SettingsView;
  snapshot: AdminSnapshot;
  bootstrap: AdminBootstrap | undefined;
  onSection: (id: string, revision: number, next: SectionView) => void;
  onSave: (type: "started" | "saved" | "failed") => void;
}) {
  // Every save a section makes goes through here, so the page's one indicator follows them all.
  const save = useCallback(async (change: SectionChange) => {
    onSave("started");
    try {
      const saved = await saveSection(entry.id, change);
      onSection(entry.id, saved.revision, saved.section);
      onSave("saved");
      return saved.section;
    } catch (cause) {
      onSave("failed");
      throw cause;
    }
  }, [entry.id, onSection, onSave]);
  const run = useCallback(async (action: string, input?: Record<string, unknown>) => {
    const outcome = await runSectionAction(entry.id, action, input);
    onSection(entry.id, outcome.revision, outcome.section);
    return outcome.result;
  }, [entry.id, onSection]);
  const props = {
    bootstrap,
    canEdit: settings.can_edit,
    run,
    save,
    secretStorage: settings.secret_storage,
    section: settings.sections[entry.id]!,
    settings,
    snapshot
  };
  return (
    <>
      <section aria-labelledby="settings-section" className="settings-section">
        <h2 id="settings-section">{entry.label}</h2>
        <p className="settings-purpose">{entry.purpose}</p>
        <entry.component {...props} />
      </section>
      {entry.side ? <div className="settings-side"><entry.side {...props} /></div> : null}
    </>
  );
}

export function Settings({ snapshot, bootstrap }: { snapshot: AdminSnapshot; bootstrap: AdminBootstrap | undefined }) {
  const [settings, setSettings] = useState<SettingsView>();
  const [error, setError] = useState("");
  const [opened, setOpened] = useState(() => sectionFromSearch(window.location.search));
  const [pageSave, reportSave] = useReducer(pageSaveReducer, initialPageSave);
  const onSave = useCallback((type: PageSaveStep) => reportSave({ type }), []);

  const load = useCallback(async () => {
    setError("");
    try {
      setSettings(await loadSettings());
    } catch (cause) {
      setError(messageOf(cause, "Settings could not be loaded. Try again."));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const onSection = useCallback((id: string, revision: number, next: SectionView) => {
    setSettings((previous) => previous && {
      ...previous,
      revision,
      sections: { ...previous.sections, [id]: next }
    });
  }, []);

  // The server never checks for updates by itself until this has been recorded.
  // If recording fails it simply keeps not checking, so there is nothing to tell the owner.
  const unrecorded = settings !== undefined && needsOpeningRecorded(settings);
  useEffect(() => {
    if (!unrecorded) return;
    runSectionAction(ABOUT_SECTION_ID, "opened")
      .then((outcome) => onSection(ABOUT_SECTION_ID, outcome.revision, outcome.section))
      .catch(() => undefined);
  }, [unrecorded, onSection]);

  const overview = useMemo(
    () => settings ? settingsOverview(settingsRegistry, settings) : undefined,
    [settings]
  );
  const sections: OverviewSection[] = overview?.groups.flatMap((group) => group.sections) ?? [];
  const current = sections.find(({ id }) => id === opened);
  const entry = settingsRegistry.find(({ id }) => id === current?.id);

  // The address names the open section so a link, or a sign-in elsewhere, can come back to it.
  const shown = settings ? current?.id ?? "overview" : opened ?? "overview";
  useEffect(() => {
    showSectionInAddress(shown);
    return () => showSectionInAddress(undefined);
  }, [shown]);

  const canEdit = settings?.can_edit !== false;
  const label = pageSaveLabel(pageSave);
  return (
    <SettingsCanEdit.Provider value={canEdit}>
      <SettingsTyping.Provider value={onSave}>
        <div className="home settings">
          <header className="settings-header">
            <div>
              <nav aria-label="Breadcrumb" className="settings-crumbs">
                <ol>
                  <li>{current ? <SectionLink id={undefined} open={setOpened}>Settings</SectionLink> : <span aria-current="page">Settings</span>}</li>
                  {current ? <li aria-current="page">{current.label}</li> : null}
                </ol>
              </nav>
              <h1><SettingsIcon aria-hidden="true" size={30} strokeWidth={1.6} />Settings</h1>
              <p className="home-lead">
                {canEdit
                  ? "This is your own server. Every change you make here saves by itself."
                  : "This is your restaurant's own server. Only an owner or admin can change these settings, so you can look but not change them."}
              </p>
            </div>
            {settings && canEdit ? (
              <p className={`settings-page-save${label === "Could not save" ? " failed" : ""}`} role="status">{label}</p>
            ) : null}
          </header>
          {error ? (
            <p className="marketing-notice failed" role="alert">
              {error} <button className="home-link" onClick={() => void load()} type="button">Try again</button>
            </p>
          ) : null}
          {overview && overview.problems.length > 0 ? (
            <section aria-labelledby="settings-problems" className="settings-problems">
              <h2 id="settings-problems">{problemsHeading(overview.problems.length)}</h2>
              <ul>
                {overview.problems.map((problem) => (
                  <li key={problem.id}>
                    <span><strong>{problem.label}.</strong> {problem.message} {problem.fix}</span>
                    {problem.id === current?.id ? null : (
                      <SectionLink id={problem.id} open={setOpened}>Open {problem.label}</SectionLink>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {overview && settings ? current && entry ? (
            <div className={entry.side ? "settings-layout with-side" : "settings-layout"}>
              <SectionList current={current.id} open={setOpened} overview={overview} />
              <OpenSection bootstrap={bootstrap} entry={entry} key={entry.id} onSave={onSave} onSection={onSection} settings={settings} snapshot={snapshot} />
            </div>
          ) : <Overview open={setOpened} overview={overview} /> : null}
        </div>
      </SettingsTyping.Provider>
    </SettingsCanEdit.Provider>
  );
}
