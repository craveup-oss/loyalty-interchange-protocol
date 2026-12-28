export type SettingsTone = "on" | "attention" | "off";

export interface SettingsProblem {
  message: string;
  fix: string;
}

/** What the overview card, the section list and the problems banner show. */
export interface SectionStatus {
  tone: SettingsTone;
  main: string;
  quiet?: string;
  problem?: SettingsProblem;
}

/** What a reader may know about a secret. The secret itself is never returned. */
export interface SecretState {
  set: boolean;
  last4?: string;
  /** Saved, but the current secret key cannot read it: ask for it again. */
  unreadable?: true;
}

/** What a section reports about itself, in the owner's words. */
export interface SectionFacts {
  /** Whether the owner has switched this on. Always-on sections say true. */
  on: boolean;
  main: string;
  quiet?: string;
  /** Worth a look, but nothing is broken. Replaces the quiet line. */
  notice?: string;
  problem?: SettingsProblem;
}

export interface SecretFact {
  /** How the owner knows this value, such as "API key". */
  label: string;
  /** Whether the section cannot work without it while switched on. */
  required: boolean;
  state: SecretState;
  /** What the owner does about it, when that is not entering the value. */
  fix?: string;
  /** Kept by the server alone: it cannot be entered, only set up again. */
  internal?: boolean;
}

export interface SectionStatusInput {
  facts: SectionFacts;
  secrets?: SecretFact[];
  secretStorage?: { available: boolean; message?: string };
}

/**
 * Turns facts into one status. Order matters: a saved value that cannot be
 * read outranks the section's own problem, which outranks a missing value.
 */
export function sectionStatus({ facts, secrets = [], secretStorage }: SectionStatusInput): SectionStatus {
  const quiet = facts.quiet ? { quiet: facts.quiet } : {};
  const unreadable = secrets.find(({ state }) => state.unreadable);
  if (unreadable) {
    const keyMissing = secretStorage?.available === false;
    return {
      tone: "attention",
      main: keyMissing
        ? `The saved ${unreadable.label} cannot be read`
        : `The ${unreadable.label} needs to be ${unreadable.internal ? "set up" : "entered"} again`,
      ...quiet,
      problem: keyMissing
        ? {
            message: `OpenRegulars cannot read the saved ${unreadable.label} because its secret key is not available.`,
            fix: secretStorage?.message ?? "Set the secret key on the server again."
          }
        : {
            message: `OpenRegulars can no longer read the saved ${unreadable.label}.`,
            fix: unreadable.fix ?? `Enter the ${unreadable.label} again.`
          }
    };
  }
  if (facts.problem) {
    return { tone: "attention", main: facts.main, ...quiet, problem: facts.problem };
  }
  const missing = facts.on
    ? secrets.find(({ required, state }) => required && !state.set)
    : undefined;
  if (missing) {
    return {
      tone: "attention",
      main: `The ${missing.label} is missing`,
      ...quiet,
      problem: {
        message: `The ${missing.label} is missing.`,
        fix: secretStorage?.available === false && secretStorage.message
          ? secretStorage.message
          : missing.fix ?? `Add the ${missing.label}.`
      }
    };
  }
  if (facts.notice) return { tone: "attention", main: facts.main, quiet: facts.notice };
  return { tone: facts.on ? "on" : "off", main: facts.main, ...quiet };
}
