/** The words and patterns the draft check reads. They are English only. */

export const PLACEHOLDER =
  /\{\{[^}]*\}\}|\$\{[^}]*\}|\{[A-Za-z_ ]{1,30}\}|\[[^\]\n]{1,40}\]|<[^>\n]{1,40}>|%[A-Za-z_]{2,}%|\b(?:FIRST_?NAME|GUEST_?NAME|NAME_HERE|TBD|XXX+)\b|_{3,}/;
export const MARKUP = /\*\*|__|`|^#{1,6}\s|\]\(/m;
export const LINK = /https?:\/\/|\bwww\.|\S@\S/i;
export const MONEY = /[$€£¥₩%]/;
/** A price or a percentage: a number together with its sign, read as one unit. */
export const AMOUNT = /[$€£¥₩]\s?\d[\d,.]*|\d[\d,.]*\s?(?:[%$€£¥₩]|percent\b|per cent\b)/gi;
/** Any other number, with the word that follows it. */
export const NUMBER = /(\d[\d,.]*)(?:\s*(\p{L}+))?/gu;
/** Everyday phrases that contain an offer or deadline word without meaning one. */
const HARMLESS = /\b(?:feel free|count on us|treat yourself|until next time|until then|until we see you)\b/gi;
export const OFFER =
  /\b(?:free|freebies?|complimentary|on the house|on us|our treat|treats?|discount\w*|coupons?|vouchers?|promo\w*|deals?|offers?|offering|bonus\w*|gift\w*|giveaways?|bogo|buy one|two for one|2 for 1|half|percent|per cent|cash ?back|credit|no charge|dollars?|bucks?|cents|money off|off (?:your|the|any|all|every|next)|sav(?:e|es|ing) (?:on|up|big|money)|savings|specials|special (?:for|offer|deal|price|menu|treat)|prices?|priced|pricing|cheap\w*|costs?|(?:double|triple|extra) (?:points?|stamps?|visits?)|extras?|upgrad\w*|surprises?|something special|and (?:so )?(?:much )?more|and then some|throw(?:ing|n)? in|thrown? in|take care of|got you covered|covered|the (?:tab|bill|check)|pay(?:ing)? for|paid for|(?:at )?no cost|nothing to pay|bring (?:a|your) (?:friend|guest|date|family)\w*|(?:get|gets|getting) one too)\b/gi;
export const REWARD_TALK =
  /\b(?:rewards?|earn(?:ed|ing|s)?|redeem\w*|claim\w*|unlock\w*|prizes?|perks?|loyalty|points|stamps?|punch card|waiting for you|(?:is|are|'s) (?:waiting|ready))\b|\d point\b/i;
/** Wording that says a reward can be used now. */
export const READY_TALK = /\b(?:(?:is|are|'s) (?:waiting|ready)|waiting for you|redeem\w*|claim\w*|you(?:'ve| have) (?:earned|unlocked|won))\b/i;
export const WHEN =
  /\b(?:(?:mon|tues|wednes|thurs|fri|satur|sun)days?|tomorrow|tonight|this (?:week|weekend|month)|next (?:week|weekend|month)|expir\w*|deadline|valid (?:until|through|till|for)|(?:until|till|through|by|before) (?:the )?(?:end|close|midnight)(?: of (?:the )?(?:day|week|month|year))?|ends? (?:on|soon|this|next)|limited[- ]time|today only|only today|last chance|while (?:supplies|stocks?) last|while it lasts|before (?:it's|it is|they're|they are) gone|miss out|running out|won't last|hurry|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? \d)/gi;

const NUMBER_WORDS = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
/** Counts written as words, two to twelve. "One" is left alone: it is as often a pronoun. */
export const NUMBER_WORD = new RegExp(`\\b(?:${NUMBER_WORDS.join("|")})\\b`, "gi");
export const numberWordValue = (word: string): string => String(NUMBER_WORDS.indexOf(word.toLowerCase()) + 2);
export const numberAsWord = (value: number): string | undefined => NUMBER_WORDS[value - 2];

const isDigit = (codePoint: number): boolean => /^\p{Nd}$/u.test(String.fromCodePoint(codePoint));

/** A digit of any script as 0 to 9. Each script's ten digits sit side by side, in order from zero. */
function plainDigit(digit: string): string {
  const codePoint = digit.codePointAt(0) ?? 0;
  let below = 0;
  while (below < 60 && isDigit(codePoint - below - 1)) below += 1;
  return String(below % 10);
}

/**
 * The text with every script's digits and percent signs as the plain ones, and full-width
 * and other look-alike letters as the usual ones. A number or an amount can be compared in
 * any language, but only once it is written one way.
 */
export function plainNumbers(text: string): string {
  return text.normalize("NFKC").replace(/\p{Nd}/gu, plainDigit).replace(/\u066A/g, "%");
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The name as a whole word, so a short name cannot match inside another word. */
export const wholeName = (name: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(name)}(?![\\p{L}\\p{N}])`, "giu");

/**
 * The text made ready to read: straight quotes, harmless phrases gone, and the given names
 * taken out as whole words so that a name such as "Free Coffee" is not mistaken for an
 * offer. Only names the owner chose are ever passed in; a guest's name never is.
 */
export function plainText(text: string, names: readonly string[] = []): string {
  return [...names]
    .filter((name) => name !== "")
    .sort((a, b) => b.length - a.length)
    .reduce((rest, name) => rest.replace(wholeName(name), " "), text.replace(/[\u2018\u2019]/g, "'"))
    .replace(HARMLESS, " ");
}

const LETTER = /^[\p{L}\p{M}]$/u;
const isLetter = (character: string | undefined): boolean => character !== undefined && LETTER.test(character);

/**
 * The matches that stand as whole words. A plain word boundary only knows the letters a to
 * z, so it would find "extra" in "extrañamos" and "ten" in "teníamos".
 */
function wholeWordMatches(pattern: RegExp, text: string): string[] {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  return [...text.matchAll(new RegExp(pattern.source, flags))]
    .filter(({ 0: match, index }) => {
      const end = index + match.length;
      return !(isLetter(match[0]) && isLetter(text[index - 1])) && !(isLetter(match[match.length - 1]) && isLetter(text[end]));
    })
    .map(([match]) => match);
}

/** Every match, lower-cased with single spaces, so the same wording compares equal. */
export function matchesOf(pattern: RegExp, text: string): string[] {
  return wholeWordMatches(pattern, text).map((match) => match.toLowerCase().replace(/\s+/g, " "));
}

/** Whether the pattern is in the text as whole words. */
export const readsAs = (pattern: RegExp, text: string): boolean => wholeWordMatches(pattern, text).length > 0;

/** Whether a word or phrase would itself be read as an offer, a reward or a day. */
export function readsAsOfferOrDay(text: string): boolean {
  return [MONEY, OFFER, REWARD_TALK, WHEN].some((pattern) => readsAs(pattern, text));
}

export function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/\p{L}+(?:'\p{L}+)*/gu) ?? [];
}
