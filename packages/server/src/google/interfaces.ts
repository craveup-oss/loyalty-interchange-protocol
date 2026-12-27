import type { Member } from "@loyalty-interchange/protocol";

/** Names of the values kept through the secrets interface. None is ever returned to the browser. */
export type GoogleSecretName = "google.client_secret" | "google.refresh_token" | "google.signing_key";

/** Implemented by the settings work: values are stored encrypted. */
export interface GoogleSecretStore {
  read(name: GoogleSecretName): Promise<string | undefined>;
  write(name: GoogleSecretName, value: string): Promise<void>;
  remove(name: GoogleSecretName): Promise<void>;
}

export interface GmailConnectionRecord {
  /** New with every sign-in and stored in the same step as its refresh token, so it tells whose token is stored. */
  id?: string;
  /** The address mail is sent from. */
  email: string;
  scopes: string[];
  connected_at: string;
  state: "connected" | "reconnect_needed";
}

/** Everything about Gmail that is not a secret. */
export interface GmailSettings {
  client_id?: string;
  /** The restaurant's name, shown as the sender and in the footer. */
  sender_name?: string;
  /** Printed under every marketing message. Marketing is refused while it is empty. */
  postal_address?: string;
  /** The server's public https address, used for unsubscribe links. */
  public_url?: string;
  daily_limit?: number;
  spacing_seconds?: number;
  connection?: GmailConnectionRecord;
}

/**
 * Implemented by the settings work. `update` must apply the change to the
 * latest stored record in one step, because the Settings screen edits the same
 * record: a save from there must not undo a connection made at the same moment,
 * or the other way round. A `refreshToken` is stored in that same step, and
 * null removes it. When `change` throws, nothing is stored and `update` rejects
 * with that error.
 */
export interface GmailSettingsStore {
  read(): Promise<GmailSettings>;
  update(change: (current: GmailSettings) => GmailSettings, refreshToken?: string | null): Promise<GmailSettings>;
}

/** The existing consent path. `CustomerDataService` already has this shape. */
export interface MarketingConsentRecorder {
  setMarketingConsent(memberId: string, marketing: boolean, source: string): Promise<unknown>;
}

export interface GmailContact {
  email?: string;
  name?: string;
}

/**
 * Where to find a guest's address: the customer profile. The member record
 * keeps the address from enrollment and misses later changes. It is asked
 * right before a message leaves, so it must answer from memory.
 */
export type GmailContactLookup = (member: Member) => GmailContact | undefined;

export type GoogleConnectorErrorCode =
  | "setup_incomplete"
  | "redirect_address"
  | "authorization_expired"
  | "authorization_denied"
  | "permission_missing"
  | "reconnect_needed"
  | "client_rejected"
  | "google_unavailable"
  | "not_saved"
  | "invalid_response";

/** Every message is written for the owner and carries no guest details or text from Google. */
export class GoogleConnectorError extends Error {
  public readonly code: GoogleConnectorErrorCode;
  public readonly status: number;

  public constructor(code: GoogleConnectorErrorCode, message: string, status = 409) {
    super(message);
    this.name = "GoogleConnectorError";
    this.code = code;
    this.status = status;
  }
}
