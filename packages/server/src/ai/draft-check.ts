import { ownerOfferIn, termsIn, type DraftTerms, type OwnerOffer } from "./draft-offer.js";
import { LINK, MARKUP, PLACEHOLDER, READY_TALK, REWARD_TALK, plainText, readsAs, sentencesByParagraph, wholeName, wordsOf } from "./draft-terms.js";
import { hasUnexpectedWord, looksEnglish } from "./draft-vocabulary.js";
import type { GuestDraftFacts } from "./guest-draft.js";

export const AI_GUEST_DRAFT_SUBJECT_LIMIT = 120;
export const AI_GUEST_DRAFT_BODY_LIMIT = 1500;

export interface GuestDraftCheckContext {
  restaurantName: string;
  facts: GuestDraftFacts;
  /** What the owner typed for this message, and nothing else. An offer made here is the owner's own. */
  ownerNote?: string | undefined;
  /** The owner's switch. On unless set to false. */
  onlyPromiseFromFacts?: boolean | undefined;
}

export interface GuestDraftProblem {
  /** What is wrong, in fixed words that can be sent back to the model. */
  problem: string;
  kind: "draft_rejected" | "offer_changed";
}

const rejected = (problem: string): GuestDraftProblem => ({ problem, kind: "draft_rejected" });
const MARKER = "\u0000";

/** Whether every number in the draft is one the facts or the owner's note gave, used as it was given. */
function numbersHold(draft: DraftTerms, offer: OwnerOffer, facts: GuestDraftFacts): boolean {
  const known = new Set([facts.visitCount, facts.daysSinceLastVisit, facts.reward?.remaining].filter((value) => value !== undefined).map(String));
  const inNote = ({ value, next }: { value: string; next: string }): boolean => offer.numbers.some((given) => given.value === value && given.next === next);
  return (
    draft.amounts.every((amount) => offer.amounts.includes(amount)) &&
    draft.numbers.every((number) => known.has(number.value) || inNote(number)) &&
    draft.numberWords.every((value) => known.has(value) || offer.numberWords.includes(value))
  );
}

/**
 * Whether a sentence that names the reward or carries the owner's offer, or the sentence
 * right after it, uses a word beyond everyday ones, the facts and the owner's note. That is
 * how a second, invented item beside a real one is caught without a list of every dish.
 */
function namesSomethingElse(text: string, promiseWords: readonly string[], allowed: ReadonlySet<string>): boolean {
  const carriesPromise = (sentence: string): boolean =>
    sentence.includes(MARKER) || readsAs(REWARD_TALK, sentence) || promiseWords.some((word) => sentence.toLowerCase().includes(word));
  return sentencesByParagraph(text).some((sentences) =>
    sentences.some((sentence, index) => carriesPromise(sentence) && [sentence, sentences[index + 1] ?? ""].some((part) => hasUnexpectedWord(part, allowed)))
  );
}

/**
 * Checks a draft in code, because a prompt alone cannot be trusted to hold. Returns what is
 * wrong, or nothing when the draft may be shown to the owner. It leans towards rejecting: a
 * wrongly rejected draft only means the standard message is used instead.
 *
 * Whatever the owner's switch says, the text must be clean, every number and the reward
 * must match the facts, and an offer from the owner's note must come through unchanged.
 * With the switch on, the draft may also promise nothing of its own.
 */
export function findGuestDraftProblem(draft: { subject: string; body: string }, context: GuestDraftCheckContext): GuestDraftProblem | undefined {
  const { restaurantName, facts } = context;
  const subject = draft.subject.trim();
  const body = draft.body.trim();
  if (subject === "" || body === "" || subject.includes("\n") || subject.length > AI_GUEST_DRAFT_SUBJECT_LIMIT || body.length > AI_GUEST_DRAFT_BODY_LIMIT) {
    return rejected("The subject must be one short line and the body must not be empty or long.");
  }
  const whole = `${subject}\n${body}`.replace(/[\u2018\u2019]/g, "'");
  if (PLACEHOLDER.test(whole) || MARKUP.test(whole)) return rejected("It left a placeholder or formatting marks in the text. Write plain finished text.");
  if (LINK.test(whole)) return rejected("It included a link or an address. Leave those out.");

  const reward = facts.reward;
  const ownerNames = [restaurantName, reward?.name ?? ""];
  const named = reward !== undefined && wholeName(reward.name).test(whole);
  const text = plainText(whole, ownerNames);
  const said = termsIn(text);
  const offer = ownerOfferIn(context.ownerNote ?? "", ownerNames);

  if (!numbersHold(said, offer, facts)) return rejected("It used a number, a price or a percentage that is not in the facts or the owner's note. Use only the ones given, exactly as given.");
  if (readsAs(REWARD_TALK, text)) {
    if (reward === undefined) return rejected("It talked about a reward, but the facts have none. Do not mention rewards.");
    if (!named) return rejected("It talked about a reward without using the reward's exact name from the facts.");
  }
  if (reward !== undefined && reward.remaining > 0 && readsAs(READY_TALK, text)) {
    return rejected("It said the reward is ready, but the facts say the guest has not reached it yet.");
  }

  if (context.onlyPromiseFromFacts !== false) {
    if (!looksEnglish(text)) return rejected("Write the email in English.");
    if (said.strayMoney || said.offers.some((word) => !offer.offers.includes(word))) {
      return rejected("It mentioned a price, a discount, a free item or another offer that is not in the facts or the owner's note. Remove it.");
    }
    if (said.days.some((day) => !offer.days.includes(day))) return rejected("It mentioned a day, a date or a deadline that is not in the facts or the owner's note. Remove it.");
    const marked = plainText(reward === undefined ? whole : whole.replace(wholeName(reward.name), MARKER), [restaurantName]);
    const allowed = new Set([...offer.words, ...wordsOf(facts.firstName ?? ""), ...wordsOf(reward?.unit ?? "")]);
    if (namesSomethingElse(marked, [...offer.amounts, ...offer.offers, ...offer.days], allowed)) {
      return rejected(
        "It named something beside the reward or the offer that is not in the facts or the owner's note. In that sentence and the next, say only how close the guest is or that the reward is waiting, in plain everyday words."
      );
    }
  }

  const missing = offer.mustAppear.filter((term) => ![...said.amounts, ...said.offers, ...said.days].includes(term));
  if (missing.length > 0) {
    return {
      kind: "offer_changed",
      problem: `It changed or left out the offer in the owner's note. Pass the offer on in the owner's own words, with the same amounts and days. Use these exactly: ${missing.join(", ")}.`
    };
  }
  return undefined;
}
