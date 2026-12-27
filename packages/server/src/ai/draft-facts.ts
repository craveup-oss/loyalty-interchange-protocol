import { numberAsWord, wholeName, wordsOf } from "./draft-terms.js";
import { contentWords } from "./draft-vocabulary.js";
import type { GuestDraftFacts } from "./guest-draft.js";

const SAYS_IT_IS_WAITING = /\b(?:ready|waiting|earned|to use|redeem\w*|claim\w*)\b/i;

export type GuestDraftFactKey = "first_name" | "visit_count" | "days_since_last_visit" | "reward" | "reward_progress" | "owner_note";

/** One thing that was sent to the model for a draft, and whether the draft shows it. */
export interface GuestDraftFactUse {
  fact: GuestDraftFactKey;
  label: string;
  value: string;
  used: boolean;
}

/**
 * Everything about the guest that was sent for this draft, in the order sent, each marked
 * with whether it can be seen in the text. Nothing is listed that was not sent.
 */
export function guestDraftFactsUsed(draft: { subject: string; body: string }, facts: GuestDraftFacts, ownerNote: string): GuestDraftFactUse[] {
  const text = `${draft.subject}\n${draft.body}`;
  const words = new Set(wordsOf(text));
  const says = (name: string): boolean => wholeName(name).test(text);
  const counts = (value: number): boolean => new RegExp(`(?<![\\d.,])${value}(?![\\d])`).test(text) || words.has(numberAsWord(value) ?? "\u0000");
  const { firstName, visitCount, daysSinceLastVisit, reward } = facts;
  return [
    ...(firstName === undefined ? [] : [{ fact: "first_name" as const, label: "First name", value: firstName, used: says(firstName) }]),
    ...(visitCount === undefined ? [] : [{ fact: "visit_count" as const, label: "Visits so far", value: String(visitCount), used: counts(visitCount) }]),
    ...(daysSinceLastVisit === undefined
      ? []
      : [{ fact: "days_since_last_visit" as const, label: "Days since last visit", value: String(daysSinceLastVisit), used: counts(daysSinceLastVisit) }]),
    ...(reward === undefined
      ? []
      : [
          { fact: "reward" as const, label: "Reward", value: reward.name, used: says(reward.name) },
          {
            fact: "reward_progress" as const,
            label: "Still to go",
            value: reward.remaining === 0 ? "Ready to use" : `${reward.remaining} ${reward.remaining === 1 ? reward.unit.replace(/s$/, "") : reward.unit}`,
            used: reward.remaining === 0 ? SAYS_IT_IS_WAITING.test(text) : counts(reward.remaining)
          }
        ]),
    ...(ownerNote === "" ? [] : [{ fact: "owner_note" as const, label: "Your note", value: ownerNote, used: contentWords(ownerNote).some((word) => words.has(word)) }])
  ];
}
