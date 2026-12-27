import { ownerOfferIn, termsIn, type DraftTerms, type OwnerOffer } from "./draft-offer.js";
import { LINK, MARKUP, PLACEHOLDER, READY_TALK, REWARD_TALK, plainNumbers, plainText, readsAs, wholeName, wordsOf } from "./draft-terms.js";
import { noteReadsAsEnglish, readsAsEnglish } from "./draft-language.js";
import { hasUnexpectedWord } from "./draft-vocabulary.js";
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

/**
 * Whether the promise check ran on a draft, or why it did not. The check reads English
 * only, so a draft or an owner's note in another language cannot be checked.
 */
export type GuestDraftPromiseCheck = "checked" | "switched_off" | "draft_not_english" | "note_not_english";

export interface GuestDraftReview {
  /** What is wrong with the draft. Absent when it may be shown to the owner. */
  problem?: GuestDraftProblem;
  promises: GuestDraftPromiseCheck;
}

const rejected = (problem: string): GuestDraftProblem => ({ problem, kind: "draft_rejected" });
const MARKER = "\u0000";

/**
 * Whether every number in the draft is one the facts or the owner's note gave, used as it
 * was given. Where the draft or the note is not in English, a number from the note may sit
 * beside any word, because other languages join a number to the word after it differently.
 * Counts written as words are looked for in an English draft only: "ten" and "four" are
 * everyday words in Spanish and French.
 */
function numbersHold(draft: DraftTerms, offer: OwnerOffer, facts: GuestDraftFacts, sameWordAfter: boolean, countsInWords: boolean): boolean {
  const known = new Set([facts.visitCount, facts.daysSinceLastVisit, facts.reward?.remaining].filter((value) => value !== undefined).map(String));
  const inNote = ({ value, next }: { value: string; next: string }): boolean => offer.numbers.some((given) => given.value === value && (!sameWordAfter || given.next === next));
  return (
    draft.amounts.every((amount) => offer.amounts.includes(amount)) &&
    draft.numbers.every((number) => known.has(number.value) || inNote(number)) &&
    (!countsInWords || draft.numberWords.every((value) => known.has(value) || offer.numberWords.includes(value)))
  );
}

/**
 * Whether a paragraph that names the reward or carries the owner's offer uses a word beyond
 * everyday ones, the facts and the owner's note. That is how a second, invented item beside
 * a real one is caught without a list of every dish.
 */
function namesSomethingElse(text: string, promiseWords: readonly string[], allowed: ReadonlySet<string>): boolean {
  const carriesPromise = (paragraph: string): boolean =>
    paragraph.includes(MARKER) || readsAs(REWARD_TALK, paragraph) || promiseWords.some((word) => paragraph.toLowerCase().includes(word));
  return text.split(/\n+/).some((paragraph) => carriesPromise(paragraph) && hasUnexpectedWord(paragraph, allowed));
}

/**
 * Checks a draft in code, because a prompt alone cannot be trusted to hold. It leans towards
 * rejecting: a wrongly rejected draft only means the standard message is used instead.
 *
 * Whatever the owner's switch says, the text must be clean, every number and the reward
 * must match the facts, and an offer from the owner's note must come through unchanged.
 * With the switch on, the draft may also promise nothing of its own.
 *
 * Numbers and amounts are compared in any language and any digits. The words these checks
 * look for are English, and they are looked for in every draft, so English wording that
 * breaks a rule is refused wherever it stands. A draft in another language is never refused
 * for its language, but a promise made in that language's own words cannot be seen. Such a
 * draft is reported as not checked for promises, so the owner is told to read it.
 */
export function reviewGuestDraft(draft: { subject: string; body: string }, context: GuestDraftCheckContext): GuestDraftReview {
  const restaurantName = plainNumbers(context.restaurantName);
  const reward = context.facts.reward === undefined ? undefined : { ...context.facts.reward, name: plainNumbers(context.facts.reward.name) };
  const firstName = plainNumbers(context.facts.firstName ?? "");
  const ownerNote = plainNumbers(context.ownerNote ?? "");
  const ownerNames = [restaurantName, reward?.name ?? ""];
  const whole = plainNumbers(`${draft.subject.trim()}\n${draft.body.trim()}`).replace(/[\u2018\u2019]/g, "'");
  const text = plainText(whole, ownerNames);

  const ownerWords = new Set(wordsOf([ownerNote, firstName, reward?.unit ?? ""].join(" ")));
  const draftReadable = readsAsEnglish(text, ownerWords);
  const noteReadable = noteReadsAsEnglish(ownerNote);
  const switchedOn = context.onlyPromiseFromFacts !== false;
  const promises = !switchedOn ? "switched_off" : !draftReadable ? "draft_not_english" : !noteReadable ? "note_not_english" : "checked";
  const problem = problemIn(draft, { whole, text, ownerNames, ownerNote, ownerWords, facts: context.facts, reward, restaurantName, draftReadable, noteReadable, switchedOn });
  return problem === undefined ? { promises } : { problem, promises };
}

/** What is wrong with a draft, or nothing when it may be shown to the owner. */
export function findGuestDraftProblem(draft: { subject: string; body: string }, context: GuestDraftCheckContext): GuestDraftProblem | undefined {
  return reviewGuestDraft(draft, context).problem;
}

/** A draft and what it is held against, with digits and look-alike letters made plain. */
interface DraftReading {
  whole: string;
  /** The whole text without the owner's own names. */
  text: string;
  ownerNames: string[];
  ownerNote: string;
  /** Every word of the note, the guest's first name and the reward's unit. */
  ownerWords: ReadonlySet<string>;
  facts: GuestDraftFacts;
  reward: GuestDraftFacts["reward"];
  restaurantName: string;
  draftReadable: boolean;
  noteReadable: boolean;
  switchedOn: boolean;
}

function problemIn(draft: { subject: string; body: string }, reading: DraftReading): GuestDraftProblem | undefined {
  const { whole, text, reward, draftReadable, noteReadable } = reading;
  const subject = draft.subject.trim();
  const body = draft.body.trim();
  if (subject === "" || body === "" || subject.includes("\n") || subject.length > AI_GUEST_DRAFT_SUBJECT_LIMIT || body.length > AI_GUEST_DRAFT_BODY_LIMIT) {
    return rejected("The subject must be one short line and the body must not be empty or long.");
  }
  if (PLACEHOLDER.test(whole) || MARKUP.test(whole)) return rejected("It left a placeholder or formatting marks in the text. Write plain finished text.");
  if (LINK.test(whole)) return rejected("It included a link or an address. Leave those out.");

  const said = termsIn(text);
  const offer = ownerOfferIn(reading.ownerNote, reading.ownerNames, noteReadable);
  if (!numbersHold(said, offer, reading.facts, draftReadable && noteReadable, draftReadable)) {
    return rejected("It used a number, a price or a percentage that is not in the facts or the owner's note. Use only the ones given, exactly as given.");
  }
  if (readsAs(REWARD_TALK, text)) {
    if (reward === undefined) return rejected("It talked about a reward, but the facts have none. Do not mention rewards.");
    if (!wholeName(reward.name).test(whole)) return rejected("It talked about a reward without using the reward's exact name from the facts.");
  }
  if (reward !== undefined && reward.remaining > 0 && readsAs(READY_TALK, text)) {
    return rejected("It said the reward is ready, but the facts say the guest has not reached it yet.");
  }

  if (reading.switchedOn) {
    if (said.strayMoney || said.offers.some((word) => !offer.offers.includes(word))) {
      return rejected("It mentioned a price, a discount, a free item or another offer that is not in the facts or the owner's note. Remove it.");
    }
    if (said.days.some((day) => !offer.days.includes(day))) return rejected("It mentioned a day, a date or a deadline that is not in the facts or the owner's note. Remove it.");
    // The list of allowed words is English and the owner's note: it can only be held against a draft when both are English.
    const marked = plainText(reward === undefined ? whole : whole.replace(wholeName(reward.name), MARKER), [reading.restaurantName]);
    if (draftReadable && noteReadable && namesSomethingElse(marked, [...offer.amounts, ...offer.offers, ...offer.days], reading.ownerWords)) {
      return rejected(
        "It named something beside the reward or the offer that is not in the facts or the owner's note. In the paragraph about the reward or the offer, say only how close the guest is, that the reward is waiting, or what the owner offered, in plain everyday words."
      );
    }
  }

  // The words a note asks for can only be looked for in an English draft. Its amounts can be looked for in any.
  const required = draftReadable ? offer.mustAppear : offer.mustAppear.filter((term) => offer.amounts.includes(term));
  const missing = required.filter((term) => ![...said.amounts, ...said.offers, ...said.days].includes(term));
  return missing.length === 0
    ? undefined
    : {
        kind: "offer_changed",
        problem: `It changed or left out the offer in the owner's note. Pass the offer on in the owner's own words, with the same amounts and days. Use these exactly: ${missing.join(", ")}.`
      };
}
