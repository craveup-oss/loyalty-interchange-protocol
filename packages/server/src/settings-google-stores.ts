import {
  GoogleConnectorError,
  type GmailSettings,
  type GmailSettingsStore,
  type GoogleSecretName,
  type GoogleSecretStore
} from "./google/interfaces.js";
import { randomBytes } from "node:crypto";
import type { SettingsSectionStore } from "./settings-section.js";

/** One test email: when, and what became of it. It holds no address and no text. */
export interface GoogleTestEmail {
  id: string;
  at: string;
  /** Written as "sending" before Google is asked. Left like that, nobody knows whether it went out. */
  state: "sending" | "sent" | "unknown";
}

/** Everything the Google section stores that is not a secret. */
export interface GoogleSettings extends GmailSettings {
  tests?: GoogleTestEmail[];
}

export type GoogleSectionStore = SettingsSectionStore<GoogleSettings>;

export const GOOGLE_UNREADABLE = {
  message: "OpenRegulars cannot read its saved Google connection, because this server's secret key has changed.",
  fix: "Put the earlier secret key back on the server. If it is lost, choose Start again and connect Google once more."
};

const NAMES: Record<GoogleSecretName, string> = {
  "google.client_secret": "client_secret",
  "google.refresh_token": "refresh_token",
  "google.signing_key": "signing_key"
};

/**
 * Makes the signing key if there is none. The edit runs on the latest stored
 * record, so when two servers do this at once the first key saved stays.
 */
async function createSigningKey(store: GoogleSectionStore): Promise<void> {
  const created = randomBytes(32).toString("base64url");
  await store.change(({ secrets }) => secrets["signing_key"] === "missing" ? { secrets: { signing_key: created } } : {});
}

async function readSecret(store: GoogleSectionStore, name: GoogleSecretName): Promise<string | undefined> {
  const reading = await store.readSecret(NAMES[name]);
  if (reading.state === "saved") return reading.value;
  if (reading.state === "missing") return undefined;
  throw name === "google.client_secret"
    ? new GoogleConnectorError("setup_incomplete", "The saved client secret can no longer be read. Enter it again.", 409)
    : new GoogleConnectorError("reconnect_needed", `${GOOGLE_UNREADABLE.message} ${GOOGLE_UNREADABLE.fix}`, 409);
}

/** The Google library's two stores, on the section's own record. */
export function googleStores(store: GoogleSectionStore): { secrets: GoogleSecretStore; gmail: GmailSettingsStore } {
  return {
    secrets: {
      async read(name) {
        const found = await readSecret(store, name);
        if (found !== undefined || name !== "google.signing_key") return found;
        await createSigningKey(store);
        return readSecret(store, name);
      },
      async write(name, value) {
        await store.change(() => ({ secrets: { [NAMES[name]]: value } }));
      },
      async remove(name) {
        await store.change(() => ({ secrets: { [NAMES[name]]: null } }));
      }
    },
    gmail: {
      read: () => store.values(),
      update: (change, refreshToken) => store.change(({ values }) => ({
        values: change(values),
        ...(refreshToken !== undefined ? { secrets: { refresh_token: refreshToken } } : {})
      }))
    }
  };
}
