/**
 * Whether an assistant is using its key, for Admin to show. The server already
 * records when each key was last used, so this needs nothing new from it.
 * No imports, so the browser can use this file.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The fields of an API key in the Admin snapshot that the status reads. */
export interface AssistantKey {
  active: boolean;
  last_used_at?: string;
  expires_at?: string;
  revoked_at?: string;
}

export type AssistantState = "no-key" | "switched-off" | "expired" | "never-used" | "working" | "not-lately";

export interface AssistantStatus {
  state: AssistantState;
  /** One plain sentence for the owner. */
  summary: string;
  lastUsedAt?: string;
}

const dateOf = (value: string) =>
  new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(value));

function ago(milliseconds: number): string {
  const some = (amount: number, unit: string) => `${amount} ${unit}${amount === 1 ? "" : "s"} ago`;
  if (milliseconds < MINUTE) return "just now";
  if (milliseconds < HOUR) return some(Math.floor(milliseconds / MINUTE), "minute");
  return some(Math.floor(milliseconds / HOUR), "hour");
}

/**
 * "Working" means the key was used in the last day. A key is used by whoever
 * holds it, so give the assistant a key of its own for this to mean anything.
 */
export function assistantStatus(key: AssistantKey | undefined, now: Date): AssistantStatus {
  if (!key) return { state: "no-key", summary: "No assistant is connected yet." };
  const lastUsedAt = key.last_used_at;
  const used = lastUsedAt ? { lastUsedAt } : {};
  if (!key.active) {
    return { state: "switched-off", summary: `This key was switched off${key.revoked_at ? ` on ${dateOf(key.revoked_at)}` : ""}. The assistant can no longer read anything.`, ...used };
  }
  if (key.expires_at && Date.parse(key.expires_at) <= now.getTime()) {
    return { state: "expired", summary: `This key ran out on ${dateOf(key.expires_at)}. Make a new one to reconnect the assistant.`, ...used };
  }
  if (!lastUsedAt) {
    return { state: "never-used", summary: "Not used yet. This changes the first time your assistant asks OpenRegulars something." };
  }
  const since = now.getTime() - Date.parse(lastUsedAt);
  return since < DAY
    ? { state: "working", summary: `Working. Your assistant last asked OpenRegulars something ${ago(Math.max(0, since))}.`, lastUsedAt }
    : { state: "not-lately", summary: `Not used lately. Your assistant last asked OpenRegulars something on ${dateOf(lastUsedAt)}.`, lastUsedAt };
}
