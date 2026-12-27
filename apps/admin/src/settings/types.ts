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
  /** Whether the person signed in may change settings: an owner or admin. */
  can_edit: boolean;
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
  /** Every section as the server sees it, for a section that mentions another. */
  settings: SettingsView;
  /** False for people who may look but not change. The shared controls already follow it. */
  canEdit: boolean;
  secretStorage: SecretStorage;
  snapshot: AdminSnapshot;
  bootstrap: AdminBootstrap | undefined;
  /** Saves part of this section. Rejects with a message the owner can read. */
  save(change: SectionChange): Promise<SectionView>;
  /** Runs one of this section's server actions, such as "send-test". */
  run(action: string, input?: Record<string, unknown>): Promise<unknown>;
}

/** The groups Settings shows, in this order. A group with no section stays hidden. */
export const SETTINGS_GROUPS = ["Writing", "Connected", "Your data · About"] as const;
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number];

export interface SettingsEntry {
  id: string;
  label: string;
  group: SettingsGroup;
  /** One sentence under the section's heading saying what it is for. */
  purpose: string;
  component: ComponentType<SectionProps>;
  /** Fills the column beside the section with facts the owner should always see. */
  side?: ComponentType<SectionProps>;
  /** Reads the section's status. Leave out to use the server's. */
  status?: (section: SectionView) => SectionStatus;
  /** The few words under the name in the list. Leave out for the status line, or "Off". */
  note?: (section: SectionView) => string;
}
