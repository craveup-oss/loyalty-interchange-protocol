import { GMAIL_DAY_MS, gmailLimits } from "./google/gmail-rules.js";
import { googlePermissionsIn } from "./google/permissions.js";
import { GOOGLE_UNREADABLE, type GoogleSettings, type GoogleTestEmail } from "./settings-google-stores.js";
import type { SettingsSectionSnapshot } from "./settings-section.js";
import type { SectionFacts } from "./settings-status.js";

export type GoogleState =
  | "not_set_up"
  | "ready_to_connect"
  | "connected"
  | "reconnect_needed"
  | "client_secret_needed"
  | "unreadable";

type Snapshot = SettingsSectionSnapshot<GoogleSettings>;

export function googleState({ values, secrets }: Snapshot): GoogleState {
  if (secrets["refresh_token"]?.unreadable || secrets["signing_key"]?.unreadable) return "unreadable";
  const hasSecret = secrets["client_secret"]?.set === true;
  if (values.connection) {
    if (!hasSecret) return "client_secret_needed";
    return values.connection.state === "connected" && secrets["refresh_token"]?.set ? "connected" : "reconnect_needed";
  }
  return values.client_id && hasSecret ? "ready_to_connect" : "not_set_up";
}

export function testsInLastDay(tests: readonly GoogleTestEmail[] | undefined, now: number): number {
  return (tests ?? []).filter(({ at }) => Date.parse(at) > now - GMAIL_DAY_MS).length;
}

const canSend = (values: GoogleSettings): boolean => googlePermissionsIn(values.connection?.scopes ?? []).send_mail;

/** What the section's own screen shows. No secret, no guest, and nothing Google said. */
export function googleInfo(snapshot: Snapshot, options: { now: number; testMode: boolean; publicUrl: string | undefined }): Record<string, unknown> {
  const { values } = snapshot;
  const last = values.tests?.at(-1);
  return {
    state: googleState(snapshot),
    ...(values.connection ? { email: values.connection.email, connected_at: values.connection.connected_at } : {}),
    send_allowed: canSend(values),
    daily_limit: gmailLimits(values).dailyLimit,
    sent_last_day: testsInLastDay(values.tests, options.now),
    ...(last ? { last_test: { at: last.at, state: last.state === "sent" ? "sent" : "unknown" } } : {}),
    ...(options.publicUrl ? { server_public_url: options.publicUrl } : {}),
    test_mode: options.testMode
  };
}

const NO_GUESTS_YET = "Emails to guests are not available yet";

export function googleFacts(snapshot: Snapshot, testMode: boolean): SectionFacts {
  const email = snapshot.values.connection?.email ?? "The mail account";
  switch (googleState(snapshot)) {
    case "unreadable":
      return { on: true, main: "The saved connection cannot be read", problem: GOOGLE_UNREADABLE };
    case "not_set_up":
      return { on: false, main: "Not set up" };
    case "ready_to_connect":
      return { on: false, main: "Ready to connect" };
    case "reconnect_needed":
      return {
        on: true,
        main: "Needs to be connected again",
        problem: { message: `Google no longer accepts the saved access for ${email}.`, fix: "Choose Connect again." }
      };
    case "client_secret_needed":
      return {
        on: true,
        main: "The client secret is missing",
        problem: { message: "The client secret is missing.", fix: "Add the client secret." }
      };
    default:
      if (!canSend(snapshot.values)) return { on: true, main: `Connected as ${email}`, notice: "Sending email is not allowed yet" };
      if (testMode) return { on: true, main: `Connected as ${email}`, notice: "A stand-in for Google is in use: no real email is sent" };
      return { on: true, main: `Connected as ${email}`, quiet: NO_GUESTS_YET };
  }
}
