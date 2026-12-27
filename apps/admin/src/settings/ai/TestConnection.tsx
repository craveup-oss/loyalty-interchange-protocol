import { useContext, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, PlugZap } from "lucide-react";
import { messageOf } from "../../admin-api.js";
import type { SectionProps } from "../types.js";
import { testLine, type AiInfo, type TestLine } from "./ai.js";
import { AiSaves } from "./saves.js";

interface Answer {
  ok: boolean;
  kept: boolean;
  changed?: boolean;
  message?: string;
}

/** What to say about a result the server did not keep. */
function unkeptLine(answer: Answer): TestLine {
  const outcome = answer.ok ? "It worked." : `Not working. ${answer.message ?? ""}`.trim();
  return {
    tone: answer.ok ? "none" : "bad",
    text: answer.changed ? `${outcome} Your settings changed while the test ran, so this result was not kept. Test again.` : outcome
  };
}

/**
 * One tiny request with the saved settings. Anything typed and not saved yet is saved
 * first. The last result stays until something that was tested changes.
 */
export function TestConnection({ info, canEdit, run }: { info: AiInfo; canEdit: boolean; run: SectionProps["run"] }) {
  const queue = useContext(AiSaves);
  const [running, setRunning] = useState(false);
  const [unkept, setUnkept] = useState<TestLine>();
  const [error, setError] = useState("");
  useEffect(() => { setUnkept(undefined); setError(""); }, [info.stamp]);

  async function test() {
    setRunning(true);
    setError("");
    setUnkept(undefined);
    try {
      const why = await queue.settle();
      if (why) {
        setError(`${why} The test was not run, so that it does not test older settings.`);
        return;
      }
      const answer = await run("test") as Answer;
      if (!answer.kept) setUnkept(unkeptLine(answer));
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
