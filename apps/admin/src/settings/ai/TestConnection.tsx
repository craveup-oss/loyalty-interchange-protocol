import { useContext, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, PlugZap } from "lucide-react";
import { messageOf } from "../../admin-api.js";
import type { SectionProps } from "../types.js";
import { testLine, type AiInfo, type TestLine } from "./ai.js";
import { AiDestinations, AiKeyHeld, AiSaves, noLongerTrue, settledFor } from "./saves.js";

interface Answer {
  /** Which settings were tested. */
  stamp: string;
  ok: boolean;
  kept: boolean;
  message?: string;
  /** The server sent nothing, such as at the monthly limit. */
  not_run?: boolean;
}

/** A result the server had nothing to keep of, such as a missing address. */
function unkeptLine(answer: Answer): TestLine {
  return { tone: answer.ok ? "none" : "bad", text: answer.ok ? "It worked." : `Not working. ${answer.message ?? ""}`.trim() };
}

/**
 * One tiny request with the saved settings. Anything typed and not saved yet is saved
 * first. The last result stays until something that was tested changes.
 */
export function TestConnection({ info, canEdit, run }: { info: AiInfo; canEdit: boolean; run: SectionProps["run"] }) {
  const queue = useContext(AiSaves);
  const destinations = useContext(AiDestinations);
  const [running, setRunning] = useState(false);
  const [answer, setAnswer] = useState<Answer>();
  const [said, setError] = useState("");
  const error = noLongerTrue(said, useContext(AiKeyHeld)) ? "" : said;
  useEffect(() => setError(""), [info.stamp]);
  // An answer about other settings than the ones saved now is never shown as the current result.
  const unkept = answer && answer.stamp === info.stamp && !answer.kept ? unkeptLine(answer) : undefined;

  async function test() {
    const clicked = destinations.onScreen();
    setRunning(true);
    setError("");
    setAnswer(undefined);
    try {
      const why = await settledFor(queue, clicked, destinations.saved);
      if (why) {
        setError(`${why} The test was not run, so that it does not test other settings than the ones you see.`);
        return;
      }
      const got = await run("test") as Answer;
      // Nothing was asked, so there is no result: the last one stays and the reason is said beside it.
      if (got.not_run) setError(got.message ?? "The test was not run.");
      else setAnswer(got);
    } catch (cause) {
      setError(messageOf(cause, "The test could not be run. Try again."));
    } finally {
      setRunning(false);
    }
  }

  const line = running ? { tone: "none" as const, text: "Testing… this sends one short request." } : unkept ?? testLine(info.test, new Date());
  return (
    <div className="ai-test">
      <p className={`ai-test-line ${line.tone}`} role="status">
        {line.tone === "good" ? <CheckCircle2 aria-hidden="true" size={18} /> : line.tone === "bad" ? <AlertTriangle aria-hidden="true" size={18} /> : null}
        <span>{line.text}</span>
      </p>
      {error ? <p className="settings-save failed" role="alert">{error}</p> : null}
      {canEdit ? (
        <button className="home-secondary" disabled={running} onClick={() => void test()} type="button">
          <PlugZap aria-hidden="true" size={16} />
          {running ? "Testing…" : info.test || unkept ? "Test again" : "Test connection"}
        </button>
      ) : null}
    </div>
  );
}
