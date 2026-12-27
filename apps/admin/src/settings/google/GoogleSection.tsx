import { useCallback, useEffect, useRef, useState } from "react";
import { messageOf } from "../../admin-api.js";
import { SettingsCard, SideCard } from "../controls.js";
import type { SectionProps } from "../types.js";
import { ClientCard } from "./ClientCard.js";
import { ConnectionCard } from "./ConnectionCard.js";
import { googleInfo, googleValues, pageAddress, type GooglePrepared, type Outcome } from "./google.js";
import { finishSignIn, takeGoogleReturn } from "./return.js";
import { SenderCard } from "./SenderCard.js";
import { SetupSteps } from "./SetupSteps.js";
import { TestEmailCard } from "./TestEmail.js";
import "./google.css";

/** The redirect address and the steps, which the server works out for the address Admin is open at. */
function usePrepared(run: SectionProps["run"], canEdit: boolean) {
  const [prepared, setPrepared] = useState<GooglePrepared>();
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setError("");
    try {
      setPrepared(await run("prepare", { page: pageAddress() }) as GooglePrepared);
    } catch (cause) {
      setError(messageOf(cause, "The setup steps could not be loaded."));
    }
  }, [run]);
  useEffect(() => { if (canEdit) void load(); }, [canEdit, load]);
  return { prepared, error, load };
}

/** What happened last. Focus moves to it, because the button that led here may be gone. */
function OutcomeNote({ outcome, finishing }: { outcome: Outcome | undefined; finishing: boolean }) {
  const note = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (outcome) note.current?.focus(); }, [outcome]);
  return (
    <div aria-live="polite" className="google-outcomes">
      {finishing ? <p className="google-outcome">Finishing the sign-in with Google…</p> : null}
      {outcome && !finishing ? <p className={outcome.ok ? "google-outcome" : "google-outcome failed"} ref={note} tabIndex={-1}>{outcome.message}</p> : null}
    </div>
  );
}

export function GoogleSection(props: SectionProps) {
  const { section, canEdit, run } = props;
  const info = googleInfo(section);
  const values = googleValues(section);
  const { prepared, error, load } = usePrepared(run, canEdit);
  const [outcome, setOutcome] = useState<Outcome>();
  const [finishing, setFinishing] = useState(false);

  useEffect(() => {
    const back = takeGoogleReturn();
    if (!back || !canEdit) return;
    setFinishing(true);
    void finishSignIn(run, back).then((answer) => {
      setFinishing(false);
      setOutcome(answer);
    });
  }, [canEdit, run]);

  const address = prepared?.address;
  const blocked = address !== undefined && !address.ok;
  const shared = { ...props, info, onOutcome: setOutcome };
  return (
    <>
      <OutcomeNote finishing={finishing} outcome={outcome} />
      {info.test_mode ? <p className="google-outcome stand-in">A stand-in for Google is in use on this server. No real email is sent.</p> : null}
      {blocked ? (
        <SettingsCard title="Google cannot be connected here yet">
          <p className="google-text">{address.problem}</p>
          <p className="google-text"><strong>What to do:</strong> {address.fix}</p>
        </SettingsCard>
      ) : null}
      {error ? <p className="settings-save failed" role="alert">{error} <button className="home-link" onClick={() => void load()} type="button">Try again</button></p> : null}
      {info.state === "not_set_up" && !canEdit ? (
        <SettingsCard><p className="google-text">Google is not set up yet. An owner or admin can do that here.</p></SettingsCard>
      ) : null}
      {info.state === "not_set_up" ? <SetupSteps folded={false} prepared={prepared} /> : null}
      <ConnectionCard {...shared} blocked={blocked} />
      <TestEmailCard {...shared} />
      {info.state === "not_set_up" ? null : <SenderCard {...shared} values={values} />}
      {canEdit || values.client_id ? <ClientCard {...shared} clientId={values.client_id} email={info.email} prepared={prepared} /> : null}
      {info.state === "not_set_up" ? null : <SetupSteps folded prepared={prepared} />}
    </>
  );
}

export function GoogleSide() {
  return (
    <SideCard title="What OpenRegulars does with Google">
      <p><strong>Now:</strong> it can send a test email from your address to yourself, when you press Send.</p>
      <p><strong>Not available yet:</strong> emailing guests from this address. Nothing here can send to a guest.</p>
      <p><strong>Never with this connection:</strong> reading, searching or deleting your mail. OpenRegulars does not ask Google for that.</p>
    </SideCard>
  );
}
