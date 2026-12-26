import { useState } from "react";
import { adminWrite, messageOf } from "../admin-api.js";
import { CommandButton } from "../components/ui/index.js";
import type { AdminSnapshot } from "../types.js";
import { asEditableProgram, describeProgram, otherChanges, requiresEmptyWorkspace } from "./program-form.js";

/** Lets a person approve a draft, including one saved by an AI assistant. */
export function DraftReview({ snapshot, onChanged }: {
  snapshot: AdminSnapshot;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [removeSample, setRemoveSample] = useState<boolean>();
  const management = snapshot.program_management;
  const draft = management?.draft;
  if (!management || !draft) return null;

  const live = asEditableProgram(management.active_program);
  const proposed = asEditableProgram(draft.program);
  const changes = live && proposed ? otherChanges(live, proposed) : [];
  const sample = snapshot.workspace?.state === "sample";
  const mustReplace = Boolean(live && proposed && requiresEmptyWorkspace(live, proposed));
  const replaceSampleData = sample && (mustReplace || (removeSample ?? live?.name !== proposed?.name));
  const blocked = mustReplace && snapshot.workspace?.state === "in_use";

  async function write(path: string, method: string, body: unknown) {
    setBusy(true);
    setError("");
    try {
      await adminWrite(path, method, body);
      await onChanged();
    } catch (cause) {
      setError(messageOf(cause, "The draft could not be updated."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="draft-review-title" className="draft-review">
      <div>
        <h3 id="draft-review-title">Draft waiting for your review: {proposed?.name ?? "Untitled program"}</h3>
        {proposed ? <ul>{describeProgram(proposed).map((rule) => <li key={rule}>{rule}</li>)}</ul> : (
          <p className="form-error">This draft cannot be summarized. Review the JSON on the Configure page.</p>
        )}
        {changes.length > 0 ? (
          <details open>
            <summary>{changes.length} other {changes.length === 1 ? "change" : "changes"} from the live program</summary>
            <ul>{changes.map((change) => <li key={change}>{change}</li>)}</ul>
            <p>See the full draft on the Configure page under Advanced.</p>
          </details>
        ) : null}
        {!draft.validation.ok ? (
          <p className="form-error">Fix before publishing: {draft.validation.issues.map(({ message }) => message).join(" ")}</p>
        ) : null}
        {blocked ? <p className="form-error">Guests already hold balances, so the currency and the points or stamps type cannot change.</p> : null}
        {sample ? (
          <label className="draft-review-option">
            <input checked={replaceSampleData} disabled={mustReplace} onChange={(event) => setRemoveSample(event.target.checked)} type="checkbox" />
            Remove the {snapshot.summary.active_members} sample guests{mustReplace ? " (required for this change)" : ""}
          </label>
        ) : null}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
      <div className="draft-review-actions">
        <CommandButton disabled={busy} onClick={() => void write("/admin/api/v1/program/draft", "DELETE", {})} variant="text">Discard</CommandButton>
        <CommandButton
          disabled={busy || blocked || !proposed || !draft.validation.ok}
          onClick={() => void write("/admin/api/v1/program/publish", "POST", {
            expected_draft_version: draft.version,
            replace_sample_data: replaceSampleData
          })}
        >
          {busy ? "Working" : "Publish"}
        </CommandButton>
      </div>
    </section>
  );
}
