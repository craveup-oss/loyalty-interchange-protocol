import type { ComponentType } from "react";
import type { AdminBootstrap, AdminSnapshot } from "../types.js";

export type SettingsTone = "on" | "attention" | "off";

export interface SectionStatus {
  tone: SettingsTone;
  main: string;
  quiet?: string;
  problem?: { message: string; fix: string };
}

/** A saved secret as the browser sees it: never the secret itself. */
export interface SecretState {
  set: boolean;
  last4?: string;
  unreadable?: true;
}

export interface SecretStorage {
  available: boolean;
  source: string;
  message?: string;
}

export interface SectionView {
  values: Record<string, unknown>;
  secrets: Record<string, SecretState>;
  status: SectionStatus;
  info?: Record<string, unknown>;
  updated_at?: string;
}

export interface SettingsView {
  revision: number;
  secret_storage: SecretStorage;
  sections: Record<string, SectionView>;
}

export interface SectionChange {
  values?: Record<string, unknown>;
  /** Text saves a secret, null removes it. */
  secrets?: Record<string, string | null>;
}

export interface SectionProps {
  section: SectionView;
  secretStorage: SecretStorage;
  snapshot: AdminSnapshot;
  bootstrap: AdminBootstrap | undefined;
  /** Saves part of this section. Rejects with a message the owner can read. */
  save(change: SectionChange): Promise<SectionView>;
  /** Runs one of this section's server actions, such as "send-test". */
  run(action: string, input?: Record<string, unknown>): Promise<unknown>;
}

export interface SettingsEntry {
  id: string;
  label: string;
  /** Heading the card sits under on the overview. */
  group: string;
  component: ComponentType<SectionProps>;
  /** Reads the section's status. Leave out to use the server's. */
  status?: (section: SectionView) => SectionStatus;
}
