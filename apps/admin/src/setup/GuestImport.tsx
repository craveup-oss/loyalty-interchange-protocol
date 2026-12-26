import { useState, type FormEvent, type ReactNode } from "react";
import { adminWrite, messageOf } from "../admin-api.js";
import { CommandButton } from "../components/ui/index.js";

/** The server accepts 1 MiB requests; JSON escaping makes a CSV larger in transit. */
const REQUEST_LIMIT_BYTES = 1_000_000;

interface ImportResult {
  created: number;
  updated: number;
  failed: number;
  errors: Array<{ row: number; detail: string }>;
}

function describeImport({ created, updated, failed, errors }: ImportResult): string {
  const added = created + updated;
  const first = errors[0] ? `Row ${errors[0].row}: ${errors[0].detail}` : "";
  if (added === 0) throw new Error(`No guests were added. ${first}`);
  const summary = `${added} ${added === 1 ? "guest" : "guests"} added.`;
  return failed > 0 ? `${summary} ${failed} ${failed === 1 ? "row needs" : "rows need"} attention. ${first}` : summary;
}

export function GuestImport({ onImported, secondary }: {
  onImported: (note: string) => Promise<void>;
  secondary?: ReactNode;
}) {
  const [csv, setCsv] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function chooseFile(file: File | undefined) {
    setCsv(undefined);
    setError("");
    if (!file) return;
    const text = file.size > REQUEST_LIMIT_BYTES ? undefined : await file.text();
    if (text === undefined || new Blob([JSON.stringify(text)]).size > REQUEST_LIMIT_BYTES) {
      setError("This file is too large. Split it into files smaller than 900 KB.");
      return;
    }
    setCsv(text);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { import: result } = await adminWrite<{ import: ImportResult }>(
        "/admin/api/v1/setup/members", "POST", { csv, idempotency_key: `import-${crypto.randomUUID()}` }
      );
      await onImported(describeImport(result));
    } catch (cause) {
      setError(messageOf(cause, "The guest list could not be added."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="guest-import" onSubmit={(event) => void submit(event)}>
      <label>Guest list (CSV)
        <input accept=".csv,text/csv" aria-describedby="csv-note" onChange={(event) => void chooseFile(event.target.files?.[0])} type="file" />
        <small id="csv-note">Needs a <code>member_id</code> column. Optional: <code>display_name</code>, <code>email</code>, <code>phone</code>, <code>marketing_consent</code>. Balances are not imported.</small>
      </label>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      <div className="setup-actions">
        {secondary ?? <span />}
        <CommandButton disabled={busy || !csv} type="submit">{busy ? "Adding guests" : "Add guests"}</CommandButton>
      </div>
    </form>
  );
}
