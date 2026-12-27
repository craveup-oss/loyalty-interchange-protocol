import type { GoogleConnection } from "./connection.js";
import { GMAIL_DAY_MS, GMAIL_POSTAL_ADDRESS_NEEDED, gmailLimits } from "./gmail-rules.js";
import type { GmailSettingsStore } from "./interfaces.js";
import { googlePermissionLines, type GoogleConnectionStatus, type GooglePermissionLine } from "./permissions.js";
import type { GmailSendLog } from "./send-log.js";
import { checkGmailPublicUrl } from "./unsubscribe.js";

/** Everything the Google section of Settings shows about sending, in one read. Holds no secret and no guest details. */
export interface GmailStatusFacts {
  state: GoogleConnectionStatus["state"];
  /** Shown as "Connected as <address>". */
  connected_as?: string;
  permissions: GooglePermissionLine[];
  can_send: boolean;
  daily_limit: number;
  /** Messages handed to Google in the last 24 hours, including any whose outcome is unknown. */
  sent_last_day: number;
  remaining_today: number;
  spacing_seconds: number;
  /** Messages that may or may not have gone out, waiting for the owner to check. */
  needs_a_look: number;
  marketing: { ready: boolean; problem?: string; unsubscribe: "link" | "reply" };
  /** True when a fake Google is in use and no real mail leaves. */
  test_mode: boolean;
}

export async function gmailStatusFacts(input: {
  connection: GoogleConnection;
  settings: GmailSettingsStore;
  log: GmailSendLog;
  now?: () => number;
}): Promise<GmailStatusFacts> {
  const status = await input.connection.status();
  const settings = await input.settings.read();
  const limits = gmailLimits(settings);
  const sent = input.log.sentSince(new Date((input.now ?? Date.now)() - GMAIL_DAY_MS));
  const hasAddress = Boolean(settings.postal_address?.trim());
  return {
    state: status.state,
    ...(status.state === "connected" && status.email ? { connected_as: status.email } : {}),
    permissions: googlePermissionLines(status.permissions),
    can_send: status.state === "connected" && status.permissions.send_mail,
    daily_limit: limits.dailyLimit,
    sent_last_day: sent,
    remaining_today: Math.max(0, limits.dailyLimit - sent),
    spacing_seconds: limits.spacingMs / 1000,
    needs_a_look: input.log.needingReview().length,
    marketing: {
      ready: hasAddress,
      ...(hasAddress ? {} : { problem: GMAIL_POSTAL_ADDRESS_NEEDED }),
      unsubscribe: checkGmailPublicUrl(settings.public_url).ok ? "link" : "reply"
    },
    test_mode: status.test_mode
  };
}
