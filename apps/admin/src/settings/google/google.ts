import { adminPath } from "../../admin-path.js";
import { checkedLabel } from "../about.js";
import type { SectionStatus, SectionView } from "../types.js";

export type GoogleState =
  | "not_set_up"
  | "ready_to_connect"
  | "connected"
  | "reconnect_needed"
  | "client_secret_needed"
  | "unreadable";

/** What the server says about the connection. */
export interface GoogleInfo {
  state: GoogleState;
  email?: string;
  connected_at?: string;
  send_allowed: boolean;
  daily_limit: number;
  sent_last_day: number;
  last_test?: { at: string; state: "sent" | "unknown" };
  /** The address whoever runs the server configured. */
  server_public_url?: string;
  test_mode: boolean;
}

/** What the owner typed. */
export interface GoogleValues {
  client_id?: string;
  sender_name?: string;
  postal_address?: string;
  public_url?: string;
  daily_limit?: number;
}

export interface GuidePart {
  title: string;
  body: string[];
  link?: { label: string; url: string };
}

export interface GooglePrepared {
  address: { ok: true; uri: string } | { ok: false; problem: string; fix: string };
  guide?: { steps: GuidePart[]; other_way: { title: string; intro: string; steps: GuidePart[] }; notes: GuidePart[] };
}

export interface Outcome {
  ok: boolean;
  message: string;
}

export interface TestPreview {
  id: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  fingerprint: string;
}

const EMPTY: GoogleInfo = { state: "not_set_up", send_allowed: false, daily_limit: 100, sent_last_day: 0, test_mode: false };

export const googleInfo = (section: SectionView): GoogleInfo => ({ ...EMPTY, ...(section.info as Partial<GoogleInfo> | undefined) });
export const googleValues = (section: SectionView): GoogleValues => section.values as GoogleValues;

/** The few words under "Google" in the list of sections. */
export function googleNote(section: SectionView): string {
  const { state, email } = googleInfo(section);
  if (state === "connected") return email ?? "Connected";
  if (state === "not_set_up") return "Not set up";
  return state === "ready_to_connect" ? "Ready to connect" : "Needs a look";
}

/** The overview card, with the last test in this browser's time. */
export function googleStatus(section: SectionView, now: Date = new Date()): SectionStatus {
  const { state, last_test: last } = googleInfo(section);
  if (section.status.tone !== "on" || state !== "connected" || !last) return section.status;
  return { ...section.status, quiet: lastTestLine(last, now) };
}

export function lastTestLine(last: GoogleInfo["last_test"], now: Date): string {
  if (!last) return "No test email sent yet";
  const when = checkedLabel(last.at, now);
  return last.state === "sent" ? `Last test email sent ${when}` : `Test email ${when}: it may or may not have gone out`;
}

export function sentLine({ sent_last_day: sent, daily_limit: limit }: GoogleInfo): string {
  return `${sent.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} sent in the last 24 hours.`;
}

/** Where Admin is open, without "/admin". The server decides whether Google may use it. */
export function pageAddress(location: Pick<Location, "origin" | "pathname"> = window.location): string {
  return `${location.origin}${adminPath("/admin", location.pathname).replace(/\/admin$/, "")}`;
}

/** What the daily limit field means: empty is the default, anything else has to be a number. */
export function limitFrom(text: string): number | null {
  const trimmed = text.trim().replaceAll(",", "");
  if (!trimmed) return null;
  const limit = Number(trimmed);
  if (!Number.isFinite(limit)) throw new Error("Enter a whole number.");
  return limit;
}
