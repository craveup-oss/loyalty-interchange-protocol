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
 * Whether the promise check ran in full on a draft, or why it did not. "checked" means the
 * check ran, never that the draft is safe to send: it catches common English offer wording
 * and amounts, and does not understand other languages or everyday phrasing.
 */
export type GuestDraftPromiseCheck = "checked" | "switched_off" | "draft_not_english" | "note_not_english";

export interface GuestDraftReview {
  /** What is wrong with the draft. Absent when it may be shown to the owner. */
  problem?: GuestDraftProblem;
  promises: GuestDraftPromiseCheck;
}

const rejected = (problem: string): GuestDraftProblem => ({ problem, kind: "draft_rejected" });
const MARKER = "\u0000";

/** A draft and what it is held against, with digits and look-alike letters made plain. */
interface Reading {
  /** Subject and body. */
  whole: string;
  /** The same without the owner's own names, so that "Free Coffee" is not read as an offer. */
  text: string;
  said: DraftTerms;
  offer: OwnerOffer;
  facts: GuestDraftFacts;
  reward: GuestDraftFacts["reward"];
  restaurantName: string;
  /** Every word of the note, the guest's first name and the reward's unit. */
  ownerWords: ReadonlySet<string>;
  draftReadable: boolean;
  noteReadable: boolean;
}

function read(draft: { subject: string; body: string }, context: GuestDraftCheckContext): Reading {
  const { facts } = context;
  const restaurantName = plainNumbers(context.restaurantName);
  const reward = facts.reward === undefined ? undefined : { ...facts.reward, name: plainNumbers(facts.reward.name) };
  const ownerNote = plainNumbers(context.ownerNote ?? "");
  const ownerNames = [restaurantName, reward?.name ?? ""];
  const whole = plainNumbers(`${draft.subject.trim()}\n${draft.body.trim()}`).replace(/[\u2018\u2019]/g, "'");
  const text = plainText(whole, ownerNames);
  const ownerWords = new Set(wordsOf([ownerNote, plainNumbers(facts.firstName ?? ""), reward?.unit ?? ""].join(" ")));
  const noteReadable = noteReadsAsEnglish(ownerNote);
  return {
    whole,
    text,
    said: termsIn(text),
    offer: ownerOfferIn(ownerNote, ownerNames, noteReadable),
    facts,
    reward,
    restaurantName,
    ownerWords,
    draftReadable: readsAsEnglish(text, ownerWords),
    noteReadable
  };
}

/** Finished plain text of a sensible length. */
function textProblem(draft: { subject: string; body: string }, whole: string): GuestDraftProblem | undefined {
  const subject = draft.subject.trim();
  const body = draft.body.trim();
  if (subject === "" || body === "" || subject.includes("\n") || subject.length > AI_GUEST_DRAFT_SUBJECT_LIMIT || body.length > AI_GUEST_DRAFT_BODY_LIMIT) {
    return rejected("The subject must be one short line and the body must not be empty or long.");
  }
  if (PLACEHOLDER.test(whole) || MARKUP.test(whole)) return rejected("It left a placeholder or formatting marks in the text. Write plain finished text.");
  if (LINK.test(whole)) return rejected("It included a link or an address. Leave those out.");
  return undefined;
}

/**
 * What can be told without reading the note's words, and so holds in every case: every
 * number and amount is one the facts or the note gave, and reward wording matches the facts.
 *
 * Where the draft or the note is not in English, a number from the note may sit beside any
 * word, because other languages join a number to the word after it differently. Counts
 * written as words are looked for in an English draft only: "ten" and "four" are everyday
 * words in Spanish and French.
 */
function factsProblem({ whole, text, said, offer, facts, reward, draftReadable, noteReadable }: Reading): GuestDraftProblem | undefined {
  const known = new Set([facts.visitCount, facts.daysSinceLastVisit, reward?.remaining].filter((value) => value !== undefined).map(String));
  const sameWordAfter = draftReadable && noteReadable;
  const inNote = ({ value, next }: { value: string; next: string }): boolean => offer.numbers.some((given) => given.value === value && (!sameWordAfter || given.next === next));
  const numbersHold =
    said.amounts.every((amount) => offer.amounts.includes(amount)) &&
    said.numbers.every((number) => known.has(number.value) || inNote(number)) &&
    (!draftReadable || said.numberWords.every((value) => known.has(value) || offer.numberWords.includes(value)));
  if (!numbersHold) return rejected("It used a number, a price or a percentage that is not in the facts or the owner's note. Use only the ones given, exactly as given.");

  if (readsAs(REWARD_TALK, text)) {
    if (reward === undefined) return rejected("It talked about a reward, but the facts have none. Do not mention rewards.");
    if (!wholeName(reward.name).test(whole)) return rejected("It talked about a reward without using the reward's exact name from the facts.");
  }
  if (reward !== undefined && reward.remaining > 0 && readsAs(READY_TALK, text)) {
    return rejected("It said the reward is ready, but the facts say the guest has not reached it yet.");
  }
  return undefined;
}

/**
 * The owner's switch: the draft may promise nothing of its own. Offer and day words are
 * English and are looked for in every draft, but whether the note gives them can only be
 * told when the note can be read, so with a note in another language they are let through.
 */
function promiseProblem({ whole, said, offer, reward, restaurantName, ownerWords, draftReadable, noteReadable }: Reading): GuestDraftProblem | undefined {
  const invented = "It mentioned a price, a discount, a free item or another offer that is not in the facts or the owner's note. Remove it.";
  if (said.strayMoney) return rejected(invented);
  if (!noteReadable) return undefined;
  if (said.offers.some((word) => !offer.offers.includes(word))) return rejected(invented);
  if (said.days.some((day) => !offer.days.includes(day))) return rejected("It mentioned a day, a date or a deadline that is not in the facts or the owner's note. Remove it.");
  if (!draftReadable) return undefined;

  // A paragraph that names the reward or carries the offer may use only everyday words, the facts and the note.
  // That catches a second, invented item beside a real one without a list of every dish.
  const promiseWords = [...offer.amounts, ...offer.offers, ...offer.days];
  const carriesPromise = (paragraph: string): boolean =>
    paragraph.includes(MARKER) || readsAs(REWARD_TALK, paragraph) || promiseWords.some((word) => paragraph.toLowerCase().includes(word));
  const marked = plainText(reward === undefined ? whole : whole.replace(wholeName(reward.name), MARKER), [restaurantName]);
  if (marked.split(/\n+/).some((paragraph) => carriesPromise(paragraph) && hasUnexpectedWord(paragraph, ownerWords))) {
    return rejected(
      "It named something beside the reward or the offer that is not in the facts or the owner's note. In the paragraph about the reward or the offer, say only how close the guest is, that the reward is waiting, or what the owner offered, in plain everyday words."
    );
  }
  return undefined;
}

/** An offer from a note that can be read must come through: its words in an English draft, its amounts in any. */
function offerProblem({ said, offer, draftReadable }: Reading): GuestDraftProblem | undefined {
  const required = draftReadable ? offer.mustAppear : offer.mustAppear.filter((term) => offer.amounts.includes(term));
  const missing = required.filter((term) => ![...said.amounts, ...said.offers, ...said.days].includes(term));
  if (missing.length === 0) return undefined;
  return {
    kind: "offer_changed",
    problem: `It changed or left out the offer in the owner's note. Pass the offer on in the owner's own words, with the same amounts and days. Use these exactly: ${missing.join(", ")}.`
  };
}

/**
 * Checks a draft in code, because a prompt alone cannot be trusted to hold. It is a net
 * behind an owner who reads every draft, not a judgement that a draft is safe to send.
 *
 * Whatever the owner's switch says, the text must be clean, every number and the reward
 * must match the facts, and an offer from the owner's note must come through unchanged.
 * With the switch on, the draft may also promise nothing of its own.
 *
 * Numbers and amounts are compared in any language and any digits. The words looked for
 * are common English ones. A draft is never refused for its language, but a promise in
 * another language's words, or in everyday English phrasing, is not seen. A draft or a
 * note that is not in English is reported as not checked, so the owner is told to read it.
 */
export function reviewGuestDraft(draft: { subject: string; body: string }, context: GuestDraftCheckContext): GuestDraftReview {
  const reading = read(draft, context);
  const switchedOn = context.onlyPromiseFromFacts !== false;
  const promises = !switchedOn ? "switched_off" : !reading.draftReadable ? "draft_not_english" : !reading.noteReadable ? "note_not_english" : "checked";
  const problem = textProblem(draft, reading.whole) ?? factsProblem(reading) ?? (switchedOn ? promiseProblem(reading) : undefined) ?? offerProblem(reading);
  return problem === undefined ? { promises } : { problem, promises };
}

/** What is wrong with a draft, or nothing when it may be shown to the owner. */
export function findGuestDraftProblem(draft: { subject: string; body: string }, context: GuestDraftCheckContext): GuestDraftProblem | undefined {
  return reviewGuestDraft(draft, context).problem;
}
