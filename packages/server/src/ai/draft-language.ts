import { OFFER, WHEN, readsAs, wordsOf } from "./draft-terms.js";
import { isEverydayWord, stem } from "./draft-vocabulary.js";

/**
 * Common English words that are not also everyday words in Spanish, French, German, Dutch,
 * Portuguese or Italian. Words those languages share with English ("is", "we", "in", "was",
 * "a", "me", "come", "time", "hi") are left out on purpose, so that their presence proves nothing.
 */
const ENGLISH_ONLY = new Set(
  `the you your yours and with from this that these those for have are our it to since would could should again back soon dear
  visit visits visited away more they their them there can get got when which while than then very only ready waiting enjoy thanks
  thank love loved next day days any us did does who were one if my she about after before how know new off free today tomorrow
  tonight monday tuesday wednesday thursday friday saturday sunday hope well miss missed by be what where here always never every
  much many each yet too take cheers welcome`.split(/\s+/)
);

const FEWEST_WORDS_IN_A_NOTE = 4;
const FEWEST_WORDS_IN_A_SENTENCE = 3;
const ENGLISH_ONLY_SHARE = 0.1;
const EVERYDAY_SHARE = 0.5;
const EVERYDAY_SHARE_IN_A_SENTENCE = 1 / 3;
const NOTE_ENGLISH_ONLY_SHARE = 0.2;
const ACCENTED_LETTERS_SHARE = 0.1;
const OTHER_WORDS_SHARE_IN_NOTE = 1 / 3;

const inAnotherScript = (word: string): boolean => /[^\p{Script=Latin}']/u.test(word);
const beyondPlainLetters = (word: string): boolean => /[^a-z']/.test(word);
const isEnglishOnly = (word: string): boolean => ENGLISH_ONLY.has(stem(word));
const isEnglish = (word: string): boolean => isEnglishOnly(word) || isEverydayWord(word);
const share = (words: readonly string[], test: (word: string) => boolean): number => words.filter(test).length / words.length;

/**
 * Whether the promise check, which reads English only, can read this text. It leans towards
 * "cannot": the cost of a wrong "cannot" is a warning to the owner, while a wrong "can"
 * would call a draft checked that was not.
 *
 * A text reads as English when it has no word in another script that the owner did not
 * type, few accented letters, enough words that only English uses, half its words everyday
 * English, and no sentence of three words or more, names aside, that is mostly something
 * else. A word or two of another Latin-script language, or a few inside an English
 * sentence, are not noticed.
 */
export function readsAsEnglish(text: string, known: ReadonlySet<string> = new Set()): boolean {
  const all = wordsOf(text);
  if (all.some((word) => inAnotherScript(word) && !known.has(word))) return false;
  const words = all.filter((word) => !inAnotherScript(word));
  if (words.length === 0) return false;
  if (share([...words.join("")], beyondPlainLetters) > ACCENTED_LETTERS_SHARE) return false;
  if (share(words, isEnglishOnly) < ENGLISH_ONLY_SHARE || share(words, isEnglish) < EVERYDAY_SHARE) return false;
  return text.split(/(?<=[.!?;:])\s+|\n+/).every((sentence) => {
    const inSentence = wordsOf(sentence).filter((word) => !inAnotherScript(word) && !known.has(word));
    return inSentence.length < FEWEST_WORDS_IN_A_SENTENCE || share(inSentence, isEnglish) >= EVERYDAY_SHARE_IN_A_SENTENCE;
  });
}

/**
 * Whether the owner's note can be read for what it offers and rules out. Notes are short, so
 * this counts words rather than letters and leans the other way: a note is set aside only
 * when it is plainly not English, because a note wrongly read costs a refused draft while a
 * note wrongly set aside leaves the draft marked as not checked. A short note with nothing English
 * in it but "no" is set aside, because "no" is an everyday word in Spanish and Portuguese
 * and would otherwise be read as ruling the note's own offer out.
 */
export function noteReadsAsEnglish(note: string): boolean {
  const words = wordsOf(note);
  if (words.length === 0) return true;
  if (share(words, beyondPlainLetters) > OTHER_WORDS_SHARE_IN_NOTE) return false;
  if (share(words, isEnglishOnly) >= NOTE_ENGLISH_ONLY_SHARE || readsAs(OFFER, note) || readsAs(WHEN, note)) return true;
  return words.length < FEWEST_WORDS_IN_A_NOTE && !words.includes("no");
}

const COMMON = new Set("the you your to a and we is in for of it at us our see be are have with from this that on hi hello dear soon visit visits back again been since come by".split(" "));

/**
 * A looser test, for the note on Home only: enough of the words are common English ones.
 * That note is thrown away when the test fails, so it must not lean towards "cannot".
 */
export function looksEnglish(text: string): boolean {
  const words = wordsOf(text);
  return words.length < 6 || words.filter((word) => COMMON.has(stem(word))).length / words.length >= 0.2;
}
