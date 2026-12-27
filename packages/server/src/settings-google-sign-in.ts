import { createHash } from "node:crypto";

export interface GoogleAnswer {
  state: string;
  code?: string;
  error?: string;
}

interface OpenSignIn {
  binding: string;
  expiresAt: number;
  answer?: GoogleAnswer;
}

const MAX_OPEN = 20;
const MAX_STATE = 1_000;
const MAX_CODE = 4_000;

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

/**
 * Holds what Google sent back until the browser that started the sign-in asks
 * for it. The callback is public, so it only looks here, in memory: an unknown
 * state costs nothing and changes nothing. The code never goes to the browser.
 */
export class GoogleSignInDesk {
  private open: ReadonlyMap<string, OpenSignIn> = new Map();
  private readonly now: () => number;

  public constructor(now: () => number) {
    this.now = now;
  }

  public start(input: { state: string; binding: string; expiresAt: number }): void {
    const live = [...this.open].filter(([, { expiresAt }]) => expiresAt > this.now()).slice(1 - MAX_OPEN);
    this.open = new Map([...live, [digest(input.state), { binding: digest(input.binding), expiresAt: input.expiresAt }]]);
  }

  /** Google sent a browser back. Only the first answer to a sign-in started here is kept. */
  public arrive(query: URLSearchParams): void {
    const state = query.get("state") ?? "";
    const code = query.get("code") ?? "";
    if (!state || state.length > MAX_STATE || code.length > MAX_CODE) return;
    const key = digest(state);
    const found = this.open.get(key);
    if (!found || found.answer || found.expiresAt <= this.now()) return;
    const answer = query.has("error") ? { state, error: "refused" } : { state, ...(code ? { code } : {}) };
    this.open = new Map([...this.open, [key, { ...found, answer }]]);
  }

  /** The answer for the browser holding this binding, once. */
  public take(binding: string): GoogleAnswer | undefined {
    const wanted = digest(binding);
    const found = [...this.open].find(([, entry]) => entry.binding === wanted && entry.answer);
    if (!found) return undefined;
    this.open = new Map([...this.open].filter(([key]) => key !== found[0]));
    return found[1].answer;
  }
}
