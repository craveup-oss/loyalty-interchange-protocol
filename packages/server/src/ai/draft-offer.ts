import { AMOUNT, NUMBER, NUMBER_WORD, OFFER, WHEN, matchesOf, numberWordValue, plainText, wordsOf } from "./draft-terms.js";

/** What a text says in amounts, numbers, offer words and days, each in a form that compares equal. */
export interface DraftTerms {
  /** Prices and percentages, sign included: "$5", "10%". */
  amounts: string[];
  /** Other numbers, each with the word after it: "9 times", "41 days". */
  numbers: Array<{ value: string; next: string }>;
  /** Counts written as words, as digits. */
  numberWords: string[];
  offers: string[];
  days: string[];
  /** A money or percent sign with no number beside it. */
  strayMoney: boolean;
}

const tidyNumber = (text: string): string => text.replace(/[.,]+$/, "").replace(/,/g, "");
const tidyAmount = (text: string): string => tidyNumber(text.toLowerCase().replace(/\s+/g, "").replace(/per?cent/, "%"));

/** Reads a text that has already been through plainText. */
export function termsIn(text: string): DraftTerms {
  const amounts = [...text.matchAll(AMOUNT)].map(([found]) => tidyAmount(found));
  const rest = text.replace(AMOUNT, " ");
  return {
    amounts,
    numbers: [...rest.matchAll(NUMBER)].map(([, value = "", next = ""]) => ({ value: tidyNumber(value), next: next.toLowerCase() })),
    numberWords: matchesOf(NUMBER_WORD, rest).map(numberWordValue),
    offers: matchesOf(OFFER, rest),
    days: matchesOf(WHEN, rest),
    strayMoney: /[$€£¥₩%]/.test(rest)
  };
}

const RULED_OUT = /\b(?:no|not|never|without|cannot|avoid|skip|stop)\b|n't\b/i;
/**
 * Everyday phrases with a "not" in them that rule nothing out. Each is kept narrow enough
 * that it cannot stand in front of an offer and refuse it: "no need to offer", "don't wait
 * for a discount", "why not to offer" and "why not offering" are refusals and stay ones.
 */
const NOT_A_REFUSAL =
  /\b(?:(?:don't|do not) (?:miss|forget)|(?:don't|do not|no need to) wait(?! for\b)|can't wait|cannot wait|why not(?! (?:to\b|\w+ing\b))|not only|no need to (?:book|reserve|call|rush|hurry)|no catch|no strings)\b/gi;

export interface OwnerOffer extends DraftTerms {
  /** Every word of the note, for sentences that carry the offer. */
  words: ReadonlySet<string>;
  /** The amounts, offer words and days the draft has to carry unchanged. */
  mustAppear: string[];
}

/**
 * What the owner's note for this message allows a draft to say and requires it to keep.
 * A sentence that rules something out ("no discounts") gives no permission and asks for
 * nothing. Only text the owner typed for this message may be passed in.
 *
 * A note that is not in English cannot be read for what it rules out or asks for: "no" is
 * an everyday word in Spanish and Portuguese. Everything in such a note counts as given and
 * nothing in it as required.
 */
export function ownerOfferIn(note: string, names: readonly string[], readable = true): OwnerOffer {
  const plain = plainText(note, names);
  if (!readable) return { ...termsIn(plain), words: new Set(wordsOf(note)), mustAppear: [] };
  const said = plain
    .split(/(?<=[.!?;])\s+|\n+/)
    .filter((sentence) => !RULED_OUT.test(sentence.replace(NOT_A_REFUSAL, " ")))
    .join("\n");
  const terms = termsIn(said);
  return { ...terms, words: new Set(wordsOf(note)), mustAppear: [...new Set([...terms.amounts, ...terms.offers, ...terms.days])] };
}
