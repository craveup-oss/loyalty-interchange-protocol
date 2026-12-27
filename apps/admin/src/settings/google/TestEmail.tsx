import { useRef, useState } from "react";
import { messageOf } from "../../admin-api.js";
import { SettingsCard } from "../controls.js";
import type { SectionProps } from "../types.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { lastTestLine, type GoogleInfo, type Outcome, type TestPreview } from "./google.js";

const LOST = "The server did not answer, so the test email may or may not have gone out. Look in the inbox before sending another.";

/** What the server said. When it did not answer at all, nobody knows whether the email left. */
export function sendFailure(cause: unknown): string {
  return cause instanceof TypeError ? LOST : messageOf(cause, LOST);
}

export function TestEmailFacts({ email }: { email: TestPreview }) {
  return (
    <>
      <dl className="google-email">
        <div><dt>From</dt><dd>{email.from}</dd></div>
        <div><dt>To</dt><dd>{email.to}</dd></div>
        <div><dt>Subject</dt><dd>{email.subject}</dd></div>
      </dl>
      <p className="google-email-text">{email.text}</p>
    </>
  );
}

export function TestEmailCard({ info, canEdit, run, onOutcome }: SectionProps & { info: GoogleInfo; onOutcome: (outcome: Outcome | undefined) => void }) {
  const opener = useRef<HTMLButtonElement>(null);
  const [preparing, setPreparing] = useState(false);
  const [sending, setSending] = useState(false);
  const [shown, setShown] = useState<TestPreview>();
  if (info.state !== "connected") return null;

  async function show() {
    setPreparing(true);
    onOutcome(undefined);
    try {
      const answer = await run("preview-test") as { ok: true; email: TestPreview } | { ok: false; message: string };
      if (answer.ok) setShown(answer.email);
      else onOutcome(answer);
    } catch (cause) {
      onOutcome({ ok: false, message: messageOf(cause, "The test email could not be written. Try again.") });
    } finally {
      setPreparing(false);
    }
  }

  async function send({ id, fingerprint }: TestPreview) {
    setSending(true);
    let outcome: Outcome;
    try {
      outcome = await run("send-test", { id, fingerprint }) as Outcome;
    } catch (cause) {
      outcome = { ok: false, message: sendFailure(cause) };
    }
    setSending(false);
    setShown(undefined);
    onOutcome(outcome);
  }

  return (
    <SettingsCard title="Send a test email to yourself">
      <p className="google-text">It goes to {info.email} and nobody else. You see the whole email before it is sent.</p>
      <div className="google-buttons">
        <button className="home-secondary" disabled={!canEdit || !info.send_allowed || preparing} onClick={() => void show()} ref={opener} type="button">
          {preparing ? "Writing…" : "Show the test email"}
        </button>
        <p className="google-quiet">{lastTestLine(info.last_test, new Date())}.</p>
      </div>
      {shown ? (
        <ConfirmDialog busy={sending} busyLabel="Sending…" confirm="Send this email" onCancel={() => setShown(undefined)} onConfirm={() => void send(shown)} opener={opener} title="Send this test email?">
          <TestEmailFacts email={shown} />
        </ConfirmDialog>
      ) : null}
    </SettingsCard>
  );
}
