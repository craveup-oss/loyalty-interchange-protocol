import { GoogleConnectorError, type GmailSettings } from "./interfaces.js";
import { GMAIL_SEND_SCOPE } from "./oauth.js";

/** One per feature. Each is asked for, shown and allowed on its own. A third (calendar) can be added here. */
export type GooglePermission = "send_mail" | "read_mail";

/**
 * The narrowest Gmail permission that includes the text of a reply. Google
 * classes it as Restricted. Nothing in this library reads mail yet: the
 * permission is only asked for when the caller names it.
 */
export const GMAIL_READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

const PERMISSIONS: ReadonlyArray<{ permission: GooglePermission; scope: string; label: string }> = [
  { permission: "send_mail", scope: GMAIL_SEND_SCOPE, label: "Send mail from this address" },
  { permission: "read_mail", scope: GMAIL_READ_SCOPE, label: "Read mail, to find guests' replies" }
];

export interface GooglePermissionLine {
  permission: GooglePermission;
  label: string;
  allowed: boolean;
}

export function googlePermissionsIn(scopes: readonly string[]): Record<GooglePermission, boolean> {
  return {
    send_mail: scopes.includes(GMAIL_SEND_SCOPE),
    read_mail: scopes.includes(GMAIL_READ_SCOPE)
  };
}

/** One line per permission, in the order Settings shows them. A missing one gets an "Allow" link. */
export function googlePermissionLines(permissions: Record<GooglePermission, boolean>): GooglePermissionLine[] {
  return PERMISSIONS.map(({ permission, label }) => ({ permission, label, allowed: permissions[permission] }));
}

/**
 * The scopes to ask Google for: what was requested, plus what the connected
 * account already allowed, so allowing one more thing never drops another.
 */
export function googleScopesToRequest(requested: readonly GooglePermission[], alreadyGranted: readonly string[]): string[] {
  const known = new Set(PERMISSIONS.map(({ permission }) => permission));
  if (!Array.isArray(requested) || requested.length === 0 || requested.some((permission) => !known.has(permission))) {
    throw new GoogleConnectorError("setup_incomplete", "Choose what to allow: sending mail, reading mail, or both.", 422);
  }
  return PERMISSIONS
    .filter(({ permission, scope }) => requested.includes(permission) || alreadyGranted.includes(scope))
    .map(({ scope }) => scope);
}

export interface GoogleConnectionStatus {
  state: "not_set_up" | "ready_to_connect" | "connected" | "reconnect_needed";
  client_id?: string;
  client_secret: { configured: boolean; last_four?: string };
  /** Shown as "Connected as <address>". */
  email?: string;
  connected_at?: string;
  permissions: Record<GooglePermission, boolean>;
  /** True when a fake Google is in use and no real mail leaves. */
  test_mode: boolean;
}

export function googleConnectionStatus(input: {
  settings: GmailSettings;
  clientSecret: string | undefined;
  hasRefreshToken: boolean;
  testMode: boolean;
}): GoogleConnectionStatus {
  const { settings, clientSecret } = input;
  const connection = settings.connection;
  const live = connection?.state === "connected" && input.hasRefreshToken;
  return {
    state: !settings.client_id || !clientSecret ? "not_set_up"
      : !connection ? "ready_to_connect"
        : live ? "connected" : "reconnect_needed",
    ...(settings.client_id ? { client_id: settings.client_id } : {}),
    client_secret: { configured: Boolean(clientSecret), ...(clientSecret ? { last_four: clientSecret.slice(-4) } : {}) },
    ...(connection ? { email: connection.email, connected_at: connection.connected_at } : {}),
    permissions: googlePermissionsIn(live ? connection.scopes : []),
    test_mode: input.testMode
  };
}
