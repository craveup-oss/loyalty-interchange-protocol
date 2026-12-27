import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { messageOf } from "../admin-api.js";
import type { AdminBootstrap, AdminSnapshot } from "../types.js";
import { settingsOverview, type OverviewSection } from "./overview.js";
import { settingsRegistry } from "./registry.js";
import { sectionFromSearch, showSectionInAddress } from "./section-url.js";
import { loadSettings, runSectionAction, saveSection } from "./settings-api.js";
import type { SectionChange, SectionView, SettingsEntry, SettingsTone, SettingsView } from "./types.js";

const toneWords: Record<SettingsTone, string> = { on: "Working", attention: "Needs a look", off: "Off" };

function Tone({ tone }: { tone: SettingsTone }) {
  return <span className={`settings-tone ${tone}`}><span className="visually-hidden">{toneWords[tone]}</span></span>;
}

function OpenSection({ entry, section, settings, snapshot, bootstrap, onSection }: {
  entry: SettingsEntry;
  section: OverviewSection;
  settings: SettingsView;
  snapshot: AdminSnapshot;
  bootstrap: AdminBootstrap | undefined;
  onSection: (id: string, revision: number, next: SectionView) => void;
}) {
  const Component = entry.component;
  const save = useCallback(async (change: SectionChange) => {
    const saved = await saveSection(entry.id, change);
    onSection(entry.id, saved.revision, saved.section);
    return saved.section;
  }, [entry.id, onSection]);
  const run = useCallback(async (action: string, input?: Record<string, unknown>) => {
    const outcome = await runSectionAction(entry.id, action, input);
    onSection(entry.id, outcome.revision, outcome.section);
    return outcome.result;
  }, [entry.id, onSection]);
  return (
    <section aria-labelledby="settings-section" className="home-card settings-section">
      <div className="home-card-heading">
        <h2 id="settings-section">{entry.label}</h2>
        <p className="settings-status"><Tone tone={section.status.tone} />{section.status.main}</p>
      </div>
      <Component
        bootstrap={bootstrap}
        run={run}
        save={save}
        secretStorage={settings.secret_storage}
        section={settings.sections[entry.id]!}
        snapshot={snapshot}
      />
    </section>
  );
}

export function Settings({ snapshot, bootstrap }: { snapshot: AdminSnapshot; bootstrap: AdminBootstrap | undefined }) {
  const [settings, setSettings] = useState<SettingsView>();
  const [error, setError] = useState("");
  const [opened, setOpened] = useState(() => sectionFromSearch(window.location.search));

  const load = useCallback(async () => {
    setError("");
    try {
      setSettings(await loadSettings());
    } catch (cause) {
      setError(messageOf(cause, "Settings could not be loaded. Try again."));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const overview = useMemo(
    () => settings ? settingsOverview(settingsRegistry, settings) : undefined,
    [settings]
  );
  const sections = overview?.groups.flatMap((group) => group.sections) ?? [];
  const current = sections.find(({ id }) => id === opened);
  const entry = settingsRegistry.find(({ id }) => id === current?.id);

  // The address names the open section so a link, or a sign-in elsewhere, can come back to it.
  const shown = settings ? current?.id ?? "overview" : opened ?? "overview";
  useEffect(() => {
    showSectionInAddress(shown);
    return () => showSectionInAddress(undefined);
  }, [shown]);

  const onSection = useCallback((id: string, revision: number, next: SectionView) => {
    setSettings((previous) => previous && {
      ...previous,
      revision,
      sections: { ...previous.sections, [id]: next }
    });
  }, []);

  return (
    <div className="home settings">
      <header>
        <h1>Settings</h1>
        {overview ? <p className="home-lead">{overview.lead}</p> : null}
      </header>
      {error ? (
        <p className="marketing-notice failed" role="alert">
          {error} <button className="home-link" onClick={() => void load()} type="button">Try again</button>
        </p>
      ) : null}
      {overview && overview.problems.length > 0 ? (
        <ul aria-label="Things that need your attention" className="settings-problems">
          {overview.problems.map((problem) => (
            <li key={problem.id}>
              <span><strong>{problem.label}.</strong> {problem.message} {problem.fix}</span>
              {problem.id === current?.id ? null : (
                <button className="home-secondary" onClick={() => setOpened(problem.id)} type="button">Open {problem.label}</button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {overview && settings ? (
        <div className="settings-layout">
          <nav aria-label="Settings sections" className="settings-list">
            <button aria-current={current ? undefined : "page"} onClick={() => setOpened(undefined)} type="button">Overview</button>
            {overview.groups.map((group) => (
              <Fragment key={group.label}>
                <p>{group.label}</p>
                {group.sections.map((section) => (
                  <button aria-current={section.id === current?.id ? "page" : undefined} key={section.id} onClick={() => setOpened(section.id)} type="button">
                    <Tone tone={section.status.tone} />{section.label}
                  </button>
                ))}
              </Fragment>
            ))}
          </nav>
          <div className="settings-main">
            {current && entry ? (
              <>
                <button className="home-link settings-back" onClick={() => setOpened(undefined)} type="button"><ArrowLeft aria-hidden="true" size={15} />All settings</button>
                <OpenSection bootstrap={bootstrap} entry={entry} onSection={onSection} section={current} settings={settings} snapshot={snapshot} />
              </>
            ) : overview.groups.map((group) => (
              <section aria-label={group.label} key={group.label}>
                <h2 className="settings-group">{group.label}</h2>
                <ul className="settings-cards">
                  {group.sections.map((section) => (
                    <li key={section.id}>
                      <button className="home-card" onClick={() => setOpened(section.id)} type="button">
                        <span className="settings-card-name"><Tone tone={section.status.tone} />{section.label}</span>
                        <strong>{section.status.main}</strong>
                        {section.status.quiet ? <span>{section.status.quiet}</span> : null}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
