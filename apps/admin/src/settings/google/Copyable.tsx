import { useState } from "react";
import { Check, Copy } from "lucide-react";

/** A value to paste somewhere else, exactly as it is. */
export function Copyable({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState<"yes" | "failed">();
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied("yes");
    } catch {
      setCopied("failed");
    }
  }
  return (
    <span className="google-copy">
      <code>{value}</code>
      <button aria-label={`Copy ${label}`} className="home-secondary" onClick={() => void copy()} type="button">
        {copied === "yes" ? <Check aria-hidden="true" size={16} /> : <Copy aria-hidden="true" size={16} />}
        {copied === "yes" ? "Copied" : "Copy"}
      </button>
      <span className={copied === "failed" ? "google-copy-failed" : "visually-hidden"} role="status">
        {copied === "yes" ? "Copied." : copied === "failed" ? "Could not copy. Select the address and copy it yourself." : ""}
      </span>
    </span>
  );
}
