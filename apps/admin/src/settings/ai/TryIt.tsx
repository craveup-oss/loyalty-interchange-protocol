import { useContext, useState } from "react";
import { PenLine } from "lucide-react";
import { messageOf } from "../../admin-api.js";
import { SettingsCard } from "../controls.js";
import type { SectionProps } from "../types.js";
import { mentionsLine, sampleIsCurrent, type AiInfo, type AiSample } from "./ai.js";
import { AiDestinations, AiKeyHeld, AiSaves, noLongerTrue, settledFor } from "./saves.js";

/** One sample message for a made-up guest, through the real service with the saved settings. */
export function TryIt({ info, enabled, canEdit, run }: { info: AiInfo; enabled: boolean; canEdit: boolean; run: SectionProps["run"] }) {
  const queue = useContext(AiSaves);
  const destinations = useContext(AiDestinations);
  const [writing, setWriting] = useState(false);
  const [sample, setSample] = useState<AiSample>();
  const [said, setError] = useState("");
  const error = noLongerTrue(said, useContext(AiKeyHeld)) ? "" : said;

  async function write() {
    const clicked = destinations.onScreen();
    setWriting(true);
    setError("");
    try {
      const why = await settledFor(queue, clicked, destinations.saved);
      if (why) {
        setSample(undefined);
        setError(`${why} No sample was written, so that it does not use other settings than the ones you see.`);
        return;
      }
      setSample(await run("try") as AiSample);
    } catch (cause) {
      setSample(undefined);
      setError(messageOf(cause, "The sample could not be written. Try again."));
    } finally {
      setWriting(false);
    }
  }

  const current = sample && sampleIsCurrent(sample, info) ? sample : undefined;
  const mentions = current ? mentionsLine(current.mentions) : undefined;
  return (
    <SettingsCard title="Try it">
      <p className="ai-lead">
        Writes one message to a made-up guest of a made-up restaurant, so you can see what your choices do: Sam, 9 visits to Example Bistro,
        last there 41 days ago, 1 visit away from a Free Coffee. It uses the settings saved above, sends nothing about a real guest, goes to
        nobody, and counts as one request.
      </p>
      {canEdit ? (
        <div className="settings-action ai-try-action">
          <button className="home-primary" disabled={writing || !enabled} onClick={() => void write()} type="button">
            <PenLine aria-hidden="true" size={16} />
            {writing ? "Writing…" : current ? "Write another" : "Write a sample"}
          </button>
          {enabled ? null : <p>Switch AI on at the top of this page to try it.</p>}
        </div>
      ) : <p className="ai-lead">Only an owner or admin can ask for a sample.</p>}
      <div aria-live="polite">
        {writing ? <p className="ai-lead">Waiting for the model…</p> : null}
        {error ? <p className="settings-save failed" role="alert">{error}</p> : null}
        {sample && !current && !writing ? <p className="ai-lead">Your settings changed since the last sample was written. Write a new one to see the difference.</p> : null}
        {current && !writing ? (
          <>
            <article aria-label="Sample message" className="ai-sample">
              <p className="ai-sample-subject"><span>Subject</span>{current.subject}</p>
              <p className="ai-sample-body">{current.body}</p>
            </article>
            <p className="ai-notice">{current.notice}</p>
            {mentions ? <p className="ai-lead">{mentions}</p> : null}
          </>
        ) : null}
      </div>
    </SettingsCard>
  );
}
