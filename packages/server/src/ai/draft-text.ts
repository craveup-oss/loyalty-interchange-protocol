/** Reading a draft in ways that need no knowledge of its language. Every pattern here runs in linear time. */

export const PLACEHOLDER =
  /\{\{[^}\n]{0,60}\}\}|\$\{[^}\n]{0,60}\}|\{[A-Za-z_ ]{1,30}\}|\[[^\]\n]{1,40}\]|<[^>\n]{1,40}>|%[A-Za-z_]{2,30}%|\b(?:FIRST_?NAME|GUEST_?NAME|NAME_HERE|TBD|XXX+)\b|_{3,}/;

/** Controls, line and paragraph separators and direction marks: they change how text is laid out or ordered without showing. */
const HIDDEN_LAYOUT = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/** One line as it may be shown: no line breaks and no hidden layout characters. Joiners that scripts and emoji need are kept. */
export function shownLine(text: string): string {
  return text.replace(/[\r\n\t\u2028\u2029]+/g, " ").replace(HIDDEN_LAYOUT, "").trim();
}

/** The same for a body, which keeps its ordinary line breaks. */
export function shownBody(text: string): string {
  return text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, " ").replace(HIDDEN_LAYOUT, "").trim();
}

const isDigit = (codePoint: number): boolean => /^\p{Nd}$/u.test(String.fromCodePoint(codePoint));

/** A digit of any script as 0 to 9. Each script's ten digits sit side by side, in order from zero. */
function plainDigit(digit: string): string {
  const codePoint = digit.codePointAt(0) ?? 0;
  let below = 0;
  while (below < 60 && isDigit(codePoint - below - 1)) below += 1;
  return String(below % 10);
}

/**
 * A copy for comparing, never for showing: full-width and other look-alike characters as the
 * usual ones, every script's digits and percent signs as the plain ones, and every invisible
 * character gone, so "1\u200b0％" reads as "10%".
 */
export function comparable(text: string): string {
  return text.normalize("NFKC").replace(/\p{Nd}/gu, plainDigit).replace(/\u066A/g, "%").replace(/\p{Cf}/gu, "").replace(/[\u2018\u2019]/g, "'");
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The name as a whole word, so a short name cannot match inside another word. */
export const wholeName = (name: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(name)}(?![\\p{L}\\p{N}])`, "giu");

/** The text with the given names taken out as whole words, longest first. */
export function withoutNames(text: string, names: readonly string[]): string {
  return [...names]
    .filter((name) => name !== "")
    .sort((a, b) => b.length - a.length)
    .reduce((rest, name) => rest.replace(wholeName(name), " "), text);
}

export interface NumberFound {
  /** Without thousands separators, so "5,000" and "5000" compare equal. */
  value: string;
  /** A price, a percentage, or any other number: a count, a time, a date. */
  kind: "money" | "percent" | "plain";
}

const MONEY_SIGN = /[$€£¥₩₹]/;
const CURRENCY_CODES = ["eur", "usd", "gbp", "krw", "jpy", "cad", "aud", "mxn", "chf"];
const MONEY_WORDS = [...CURRENCY_CODES, "euros", "euro", "dollars", "dollar", "bucks", "buck", "pounds", "pound", "pesos", "peso", "dólares", "dólar", "원", "만원", "천원", "유로", "달러", "엔"];
/** A currency sign or code just before the number, as in "$9" and "EUR 41". */
const MONEY_BEFORE = new RegExp(`(?:[$€£¥₩₹]|(?<![\\p{L}])(?:${CURRENCY_CODES.join("|")}))\\p{M}{0,4} ?$`, "iu");
const PERCENT_WORDS = ["percent", "per cent", "pct", "por ciento", "pour cent", "prozent", "퍼센트"];
const LETTER = /^[\p{L}\p{M}]$/u;
const LATIN = /^[\p{Script=Latin} ]+$/u;

/** Whether the text opens with one of the words. A Latin word must end there; a Korean one may carry an ending. */
function opensWith(text: string, words: readonly string[]): boolean {
  return words.some((word) => text.startsWith(word) && !(LATIN.test(word) && LETTER.test(text[word.length] ?? "")));
}

/** Every number written in digits, with whether a currency or a percent sign or word stands beside it. Pass comparable text. */
export function numbersIn(text: string): NumberFound[] {
  return [...text.matchAll(/\d+(?:[.,]\d+)*/g)].map(({ 0: found, index }) => {
    const before = text.slice(Math.max(0, index - 6), index);
    // A combining mark or a variation selector between a number and its sign does not separate them.
    const rest = text.slice(index + found.length, index + found.length + 16).replace(/^\p{M}+/u, "").toLowerCase();
    const after = rest.startsWith(" ") ? rest.slice(1) : rest;
    const value = found.replace(/[.,](?=\d{3}(?!\d))/g, "").replace(",", ".");
    if (MONEY_BEFORE.test(before) || MONEY_SIGN.test(after[0] ?? "") || opensWith(after, MONEY_WORDS)) return { value, kind: "money" };
    return { value, kind: after.startsWith("%") || opensWith(after, PERCENT_WORDS) ? "percent" : "plain" };
  });
}

const SCHEME_LINK = /[a-z][a-z0-9+.-]{0,15}:\/\/[^\s]+/giu;
const DOTTED_NAME = /(?<![\p{L}\p{N}])(?:[\p{L}\p{N}-]+\.)+[a-z]{2,24}(?![\p{L}\p{N}-])/giu;
const SENTENCE_START = /^[A-Z][a-z]+$/;

/** One spelling for comparing: small letters, no scheme, no "www.", no closing punctuation or slash. */
function sameLink(link: string): string {
  return link
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[^\p{L}\p{N}]+$/u, "");
}

/**
 * Links, bare domains and email addresses, found anywhere in the text. Pass comparable text.
 * The rule: anything with "://", and any dotted name ending in 2 to 24 plain letters ("evil.com",
 * "EVIL.COM", "a.b.co"), with whatever path follows it. A dotted name is left alone only when its
 * last part is written like the start of a sentence, one capital then small letters ("soon.See"),
 * and nothing marks it as an address: no "www.", no "@" before it and no "/", "?x", "#x" or ":80"
 * after it. A number such as "7.30pm" never ends in plain letters, so it is never one.
 */
export function linksIn(text: string): string[] {
  const dotted = [...text.matchAll(DOTTED_NAME)].flatMap(({ 0: name, index }) => {
    const after = text.slice(index + name.length);
    const path = /^(?:\/|[?#](?=[^\s])|:\d)[^\s]*/u.exec(after)?.[0] ?? "";
    const marked = path !== "" || /^www\./i.test(name) || text[index - 1] === "@";
    return marked || !SENTENCE_START.test(name.slice(name.lastIndexOf(".") + 1)) ? [sameLink(name + path)] : [];
  });
  return [...new Set([...[...text.matchAll(SCHEME_LINK)].map(([link]) => sameLink(link)), ...dotted])];
}
