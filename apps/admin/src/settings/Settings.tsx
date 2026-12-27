import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import { Settings as SettingsIcon } from "lucide-react";
import type { AdminBootstrap, AdminSnapshot } from "../types.js";
import { SettingsCanEdit, SettingsTyping } from "./page-context.js";
import { settingsOverview, type OverviewSection } from "./overview.js";
import { initialPageSave, pageSaveLabel, pageSaveReducer, type PageSaveStep } from "./page-save.js";
import { settingsRegistry } from "./registry.js";
import { SECTION_HEADING_ID } from "./section-focus.js";
import { sectionFromSearch, showSectionInAddress } from "./section-url.js";
import type { SectionAnswer } from "./settings-answers.js";
import { runSectionAction, saveSection } from "./settings-api.js";
import { Overview, Problems, SectionLink, SectionList, type Open } from "./SettingsNav.js";
import type { SectionChange, SettingsEntry, SettingsView } from "./types.js";
import { useFocusOnMove, useSettings } from "./use-settings.js";

function OpenSection({ entry, settings, snapshot, bootstrap, onSection, onSave }: {
  entry: SettingsEntry;
  settings: SettingsView;
  snapshot: AdminSnapshot;
  bootstrap: AdminBootstrap | undefined;
  onSection: (id: string, answer: SectionAnswer) => void;
  onSave: (type: "started" | "saved" | "failed") => void;
}) {
  // Every save a section makes goes through here, so the page's one indicator follows them all.
  const save = useCallback(async (change: SectionChange) => {
    onSave("started");
    try {
      const saved = await saveSection(entry.id, change);
      onSection(entry.id, saved);
      onSave("saved");
      return saved.section;
    } catch (cause) {
      onSave("failed");
      throw cause;
    }
  }, [entry.id, onSection, onSave]);
  const run = useCallback(async (action: string, input?: Record<string, unknown>) => {
    const outcome = await runSectionAction(entry.id, action, input);
    onSection(entry.id, outcome);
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
      <section aria-labelledby={SECTION_HEADING_ID} className="settings-section">
        <h2 id={SECTION_HEADING_ID} tabIndex={-1}>{entry.label}</h2>
        <p className="settings-purpose">{entry.purpose}</p>
        <entry.component {...props} />
      </section>
      {entry.side ? <div className="settings-side"><entry.side {...props} /></div> : null}
    </>
  );
}

function SettingsHeader({ current, canEdit, saveLabel, open }: {
  current: OverviewSection | undefined;
  canEdit: boolean;
  /** The page's one save indicator. Left out while there is nothing to save. */
  saveLabel: string | undefined;
  open: Open;
}) {
  return (
    <header className="settings-header">
      <div>
        <nav aria-label="Breadcrumb" className="settings-crumbs">
          <ol>
            <li>{current ? <SectionLink id={undefined} open={open}>Settings</SectionLink> : <span aria-current="page">Settings</span>}</li>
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
      {saveLabel ? (
        <p className={`settings-page-save${saveLabel === "Could not save" ? " failed" : ""}`} role="status">{saveLabel}</p>
      ) : null}
    </header>
  );
}

/** The address names the open section so a link, or a sign-in elsewhere, can come back to it. */
function useSectionInAddress(shown: string): void {
  useEffect(() => {
    showSectionInAddress(shown);
    return () => showSectionInAddress(undefined);
  }, [shown]);
}

export function Settings({ snapshot, bootstrap }: { snapshot: AdminSnapshot; bootstrap: AdminBootstrap | undefined }) {
  const { settings, error, load, onSection } = useSettings();
  const [opened, setOpened] = useState(() => sectionFromSearch(window.location.search));
  const [pageSave, reportSave] = useReducer(pageSaveReducer, initialPageSave);
  const onSave = useCallback((type: PageSaveStep) => reportSave({ type }), []);
  const overview = useMemo(() => settings ? settingsOverview(settingsRegistry, settings) : undefined, [settings]);
  const current = overview?.groups.flatMap((group) => group.sections).find(({ id }) => id === opened);
  const entry = settingsRegistry.find(({ id }) => id === current?.id);
  useSectionInAddress(settings ? current?.id ?? "overview" : opened ?? "overview");
  const moving = useFocusOnMove(current?.id);
  const open = useCallback<Open>((id) => {
    moving();
    setOpened(id);
  }, [moving]);
  const canEdit = settings?.can_edit !== false;
  return (
    <SettingsCanEdit.Provider value={canEdit}>
      <SettingsTyping.Provider value={onSave}>
        <div className="home settings">
          <SettingsHeader canEdit={canEdit} current={current} open={open} saveLabel={settings && canEdit ? pageSaveLabel(pageSave) : undefined} />
          {error ? (
            <p className="marketing-notice failed" role="alert">
              {error} <button className="home-link" onClick={() => void load()} type="button">Try again</button>
            </p>
          ) : null}
          {overview ? <Problems currentId={current?.id} open={open} overview={overview} /> : null}
          {overview && settings ? current && entry ? (
            <div className={entry.side ? "settings-layout with-side" : "settings-layout"}>
              <SectionList current={current.id} open={open} overview={overview} />
              <OpenSection bootstrap={bootstrap} entry={entry} key={entry.id} onSave={onSave} onSection={onSection} settings={settings} snapshot={snapshot} />
            </div>
          ) : <Overview open={open} overview={overview} /> : null}
        </div>
      </SettingsTyping.Provider>
    </SettingsCanEdit.Provider>
  );
}
