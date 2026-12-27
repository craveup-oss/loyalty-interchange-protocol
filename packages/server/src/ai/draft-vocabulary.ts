import { wordsOf } from "./draft-terms.js";

/**
 * The everyday words a paragraph about a reward or an offer may use besides the facts and
 * the owner's note. A paragraph that says how close a guest is, or that a reward is waiting,
 * needs nothing else; any other word there may be naming a second, invented item. Counts in
 * words are listed because the numbers themselves are checked against the facts elsewhere.
 */
const SAFE = new Set(
  `a an the and or but so if as at by for from in into of on to up out over with within without about after before again all any each every few some such than that this these those through until
  i me my mine we us our ours you your yours yourself it its they them their he she his her hers him who what when whenever where which while why how
  am is are was were be been being do does did doing done has have had having will would can could may might must shall should need needs needed let lets
  hi hello hey dear thanks thank cheers warmly best regards sincerely wishes kind welcome please sorry glad happy excited thrilled delighted lovely nice great good wonderful little quick short friendly warm
  heads note reminder news hope hoping wish wanted want wants love loved like liked miss missed missing appreciate appreciated grateful
  visit visits visited visiting stop stops stopped stopping drop dropped dropping come comes came coming swing pop see seeing seen saw join joined joining back soon next last time times day days since ago long far
  close closer near nearly almost away left remaining remain remains go goes going gone get gets getting got reach reached reaching hit earn earned earning earns collect collected collecting use used using
  enjoy enjoyed enjoying claim claimed redeem redeemed redeeming pick wait waiting waits awaits await ready here there order ordered ordering mention ask tell told know knew remind reminding remember forget forgot
  keep keeps kept hold holding save saved saving make made making serve served serving pour brew bring hand take point points stamp stamps card reward rewards loyalty program member regular regulars guest
  favorite favourite friend friends family team crew everyone folks place spot door doors table seat counter kitchen house home
  just only already still even really truly well always never ever often lately recently today now then later anytime together first new whole full step steps way one single more less most much very too also
  two three four five six seven eight nine ten eleven twelve week weeks month months year years
  no not nor own same other once look looking looks feel feeling think thinking thought say said saying mean means hear heard find found being`
    .split(/\s+/)
    .filter((word) => word !== "")
);

const CONTRACTED: Record<string, string> = { ca: "can", wo: "will" };

/** "you're" as "you", "don't" as "do": the word a contraction stands on. */
function stem(word: string): string {
  const base = word.replace(/n't$/, "").replace(/'(?:s|re|ve|ll|d|m)$/, "");
  return CONTRACTED[base] ?? base;
}

export const isEverydayWord = (word: string): boolean => SAFE.has(stem(word.toLowerCase()));

/** Whether a sentence uses any word outside the everyday ones and the ones allowed for this draft. */
export function hasUnexpectedWord(sentence: string, allowed: ReadonlySet<string>): boolean {
  return wordsOf(sentence.replace(/\d+(?:st|nd|rd|th)?/g, " ")).some((word) => !SAFE.has(stem(word)) && !allowed.has(word) && !allowed.has(stem(word)));
}

/** Words that carry meaning of their own: four letters or more and not an everyday word. */
export function contentWords(text: string): string[] {
  return wordsOf(text).filter((word) => word.length >= 4 && !SAFE.has(stem(word)));
}

const ENGLISH = new Set("the you your to a and we is in for of it at us our see be are have with from this that on hi hello dear soon visit visits back again been since come by".split(" "));

/** A rough test that a text is English: enough of its words are common English ones. */
export function looksEnglish(text: string): boolean {
  const words = wordsOf(text);
  return words.length < 6 || words.filter((word) => ENGLISH.has(stem(word))).length / words.length >= 0.2;
}
