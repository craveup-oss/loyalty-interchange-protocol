import type { SecretState, SecretStorage } from "./types.js";

export interface SecretSummary {
  line: string;
  /** False when this server cannot save secrets at all. */
  canEnter: boolean;
  saved: boolean;
}

export function secretSummary(state: SecretState, storage: SecretStorage): SecretSummary {
  if (!storage.available) {
    return {
      line: storage.message ?? "Passwords and keys cannot be saved on this server yet.",
      canEnter: false,
      saved: false
    };
  }
  if (state.unreadable) {
    return { line: "OpenRegulars can no longer read what was saved. Enter it again.", canEnter: true, saved: false };
  }
  if (!state.set) return { line: "Not saved yet.", canEnter: true, saved: false };
  return { line: state.last4 ? `Saved. Ends in ${state.last4}.` : "Saved.", canEnter: true, saved: true };
}
