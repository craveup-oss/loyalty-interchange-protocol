import { useState } from "react";
import { ExternalLink } from "lucide-react";
import { ABOUT_SECTION_ID } from "./about.js";
import { saveSection } from "./settings-api.js";

export interface UpdateNoticeFacts {
  latest_version: string;
  release_url: string;
}

/** The sidebar's word that a newer version is out. It only exists once one is. */
export function UpdateNotice({ notice }: { notice: UpdateNoticeFacts }) {
  const [putOff, setPutOff] = useState<string>();
  if (putOff === notice.latest_version) return null;

  function notNow() {
    setPutOff(notice.latest_version);
    // Remembered on the server for everyone. Someone who may not change
    // settings is refused, and then it stays hidden for this visit only.
    saveSection(ABOUT_SECTION_ID, { values: { dismissed_version: notice.latest_version } }).catch(() => undefined);
  }

  return (
    <aside aria-label="A newer version is out" className="update-notice">
      <strong>Version {notice.latest_version} is out</strong>
      <a href={notice.release_url} rel="noreferrer" target="_blank">See what is new<ExternalLink aria-hidden="true" size={13} /></a>
      <button onClick={notNow} type="button">Not now</button>
    </aside>
  );
}
