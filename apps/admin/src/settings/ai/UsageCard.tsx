import { SettingsCard } from "../controls.js";
import { usageLines, type AiUsage } from "./ai.js";

/** AI use by task and month. Counts only: nothing that was sent or written is kept. */
export function UsageCard({ usage }: { usage: AiUsage }) {
  const lines = usageLines(usage);
  return (
    <SettingsCard title="Usage">
      <p className="ai-lead">Every request to the AI service, by month. Only counts are kept, never what was sent or written. Months are counted in UTC.</p>
      {lines === undefined ? <p className="ai-lead" role="status">Usage cannot be read right now. Open Settings again in a moment.</p> : null}
      {lines?.length === 0 ? <p className="ai-lead">No requests yet.</p> : null}
      {lines && lines.length > 0 ? (
        <div className="ai-usage">
          <table>
            <thead>
              <tr><th scope="col">Month</th><th scope="col">For</th><th scope="col">Requests</th><th scope="col">Tokens in</th><th scope="col">Tokens out</th></tr>
            </thead>
            <tbody>
              {lines.map((line) => (
                <tr key={line.key}>
                  <th scope="row">{line.month}</th>
                  <td data-label="For">{line.what}</td>
                  <td data-label="Requests">{line.requests}{line.detail ? <small> ({line.detail})</small> : null}</td>
                  <td data-label="Tokens in">{line.tokensIn}</td>
                  <td data-label="Tokens out">{line.tokensOut}{line.tokensNote ? <small> ({line.tokensNote})</small> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </SettingsCard>
  );
}
