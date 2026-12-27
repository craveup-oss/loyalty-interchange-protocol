import { useSyncExternalStore } from "react";
import { ExternalLink } from "lucide-react";
import { SideCard } from "../controls.js";
import type { SectionProps } from "../types.js";
import { AI_DATA_GUIDE_URL, type AiInfo, type AiValues } from "./ai.js";
import { pendingProvider } from "./saves.js";

/** "Where your data goes", in the server's own sentences. It follows a card the moment it is clicked. */
export function AiSide({ section }: SectionProps) {
  const info = section.info as unknown as AiInfo;
  const values = section.values as unknown as AiValues;
  const pending = useSyncExternalStore(pendingProvider.subscribe, pendingProvider.get);
  const flow = pending && pending !== values.provider ? info.cards[pending].flow : info.flow;
  return (
    <SideCard title="Where your data goes">
      <p className="ai-side-where" role="status">{values.enabled ? flow.destination : `AI is off, so nothing is sent. When it is on: ${flow.destination}`}</p>
      <h4>What is sent</h4>
      <ul>{flow.leaves.map((line) => <li key={line}>{line}</li>)}</ul>
      <p>“Try it” sends the same kind of details for a made-up guest, never a real one. “Test connection” sends one short fixed question.</p>
      <h4>What never leaves</h4>
      <ul>{flow.never_leaves.map((line) => <li key={line}>{line}</li>)}</ul>
      <a className="settings-out" href={AI_DATA_GUIDE_URL} rel="noreferrer" target="_blank">
        How AI drafting handles data<ExternalLink aria-hidden="true" size={14} />
      </a>
    </SideCard>
  );
}
