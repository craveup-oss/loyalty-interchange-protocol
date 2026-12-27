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
const MONEY_WORDS = ["euros", "euro", "dollars", "dollar", "bucks", "buck", "pounds", "pound", "pesos", "peso", "dólares", "dólar", "원", "유로", "달러", "엔"];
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
    if (/[$€£¥₩₹]\p{M}{0,4} ?$/u.test(before) || MONEY_SIGN.test(after[0] ?? "") || opensWith(after, MONEY_WORDS)) return { value, kind: "money" };
    return { value, kind: after.startsWith("%") || opensWith(after, PERCENT_WORDS) ? "percent" : "plain" };
  });
}

function isLink(token: string): boolean {
  if (token.includes("://") || /^www\./i.test(token)) return true;
  const at = token.indexOf("@");
  if (at > 0 && token.indexOf(".", at) > at + 1 && !token.endsWith(".")) return true;
  const slash = token.indexOf("/");
  const host = slash === -1 ? token : token.slice(0, slash);
  const labels = host.split(".");
  const last = labels[labels.length - 1] ?? "";
  if (labels.length < 2 || labels.some((label) => !/^[\p{L}\p{N}-]+$/u.test(label))) return false;
  // "evil.example/x" in any script. Without a path, only a name written all in small plain letters, so "soon.See" is left alone.
  return slash === -1 ? /^[a-z0-9.-]+$/.test(host) && /^[a-z]{2,24}$/.test(last) : slash < token.length - 1 && /^\p{L}{2,}$/u.test(last);
}

const WORD_CHARACTER = /^[\p{L}\p{N}]$/u;

/** The token without the punctuation around it. A closing slash is kept: it is part of a link. */
function bare(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && !WORD_CHARACTER.test(token[start] ?? "")) start += 1;
  while (end > start && !WORD_CHARACTER.test(token[end - 1] ?? "") && token[end - 1] !== "/") end -= 1;
  return token.slice(start, end);
}

/** Links, bare domains and email addresses, in small letters. Pass comparable text. */
export function linksIn(text: string): string[] {
  return text
    .split(/\s+/)
    .map(bare)
    .filter(isLink)
    .map((token) => token.toLowerCase());
}
