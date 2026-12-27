/** Reading a draft in ways that need no knowledge of its language. Every pattern here runs in linear time. */

export const PLACEHOLDER =
  /\{\{[^}\n]{0,60}\}\}|\$\{[^}\n]{0,60}\}|\{[A-Za-z_ ]{1,30}\}|\[[^\]\n]{1,40}\]|<[^>\n]{1,40}>|%[A-Za-z_]{2,30}%|\b(?:FIRST_?NAME|GUEST_?NAME|NAME_HERE|TBD|XXX+)\b|_{3,}/g;

/** Controls, line and paragraph separators, direction marks and blank filler letters: they change how text is laid out or ordered without showing. */
const HIDDEN_LAYOUT = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u115F\u1160\u3164\uFFA0\u2800]/g;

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
  return text
    .normalize("NFKC")
    .replace(/\p{Nd}/gu, plainDigit)
    .replace(/\u066A/g, "%")
    .replace(/[\p{Cf}\uFE00-\uFE0F\u034F\u{E0100}-\u{E01EF}]/gu, "")
    .replace(/\u3002/g, ".")
    .replace(/[\u2018\u2019]/g, "'");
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

/** A stretch of the text, from `start` up to `end`. */
export interface Found {
  start: number;
  end: number;
}

/** Where the given names stand in the text as whole words. */
export function nameSpans(text: string, names: readonly string[]): Found[] {
  return names.filter((name) => name !== "").flatMap((name) => [...text.matchAll(wholeName(name))].map(({ 0: found, index }) => ({ start: index, end: index + found.length })));
}

/** Whether something lies wholly inside one of the stretches, so it is part of a name and nothing more. */
export const within = ({ start, end }: Found, spans: readonly Found[]): boolean => spans.some((span) => span.start <= start && end <= span.end);

export interface LinkFound extends Found {
  /** One spelling for comparing: small letters, no scheme, no "www.", no closing punctuation or slash. */
  value: string;
}

const SCHEME_LINK = /[a-z][a-z0-9+.-]{0,15}:\/\/[^\s]+/giu;
const DOTTED_NAME =
  /(?<![\p{L}\p{N}])(?:[\p{L}\p{N}][\p{L}\p{N}._%+-]{0,63}@)?((?:[\p{L}\p{N}-]+\.)+)([a-z][a-z0-9-]*(?![a-z0-9-])|\p{L}[\p{L}\p{N}-]*(?![\p{L}\p{N}-]))/giu;
/** The endings that are a web address however they are written. Short on purpose; every other ending falls under the rule below. */
const USUAL_ENDINGS = new Set("com net org io co app dev ai info biz shop store online site xyz edu gov".split(" "));

const sameLink = (link: string): string =>
  link
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[^\p{L}\p{N}]+$/u, "");

/**
 * Whether a dotted word with nothing else marking it is a web address. Yes for a usual ending
 * ("x.com", "Evil.Com") and for punycode. No when the ending is one letter ("a.m", "U.S.A"),
 * is written like the start of a sentence ("Thanks.See"), is not in Latin letters (a missing
 * space after a full stop in Korean or Japanese looks the same), or follows parts of one or
 * two characters only ("p.ej", "EE.UU"). Anything else, such as "bit.ly", is taken as one.
 */
function bareNameIsLink(labels: string, ending: string): boolean {
  if (USUAL_ENDINGS.has(ending.toLowerCase()) || /^xn--/i.test(ending)) return true;
  if (ending.length < 2 || !/^[a-z0-9-]+$/i.test(ending) || /^[A-Z][a-z]+$/.test(ending)) return false;
  return labels.split(".").some((label) => label.length > 2);
}

/**
 * Links, bare domains and email addresses, found anywhere in the text. Pass comparable text.
 * Always a link: anything with "://", and a dotted name with "www." in front, an "@" before
 * it, or "/", "?x", "#x" or ":80" after it. An email address is one value, name and all.
 * A dotted word with none of those is judged by bareNameIsLink.
 */
export function linksIn(text: string): LinkFound[] {
  const withScheme = [...text.matchAll(SCHEME_LINK)].map(({ 0: link, index }) => ({ start: index, end: index + link.length, value: sameLink(link) }));
  const dotted = [...text.matchAll(DOTTED_NAME)].flatMap(({ 0: name, 1: labels = "", 2: ending = "", index }) => {
    const path = /^(?:\/|[?#](?=[^\s])|:\d)[^\s]*/u.exec(text.slice(index + name.length))?.[0] ?? "";
    const marked = path !== "" || name.includes("@") || text[index - 1] === "@" || /^www\./i.test(name);
    const found = { start: index, end: index + name.length + path.length, value: sameLink(name + path) };
    return (marked || bareNameIsLink(labels, ending)) && !within(found, withScheme) ? [found] : [];
  });
  return [...withScheme, ...dotted];
}

export interface NumberFound extends Found {
  /** A price, a percentage, a time of day, or any other number: a count, a date, a phone number. */
  kind: "money" | "percent" | "time" | "plain";
  /** The number itself: "5,000", "5000" and "5천" are all 5000. For a time, the hour as written. */
  value: number;
  /** For a time, the minutes after midnight it can mean: "7:00" is 420 or 1140, "7pm" only 1140. */
  minutes?: number[];
  /** For a long run of digits, its groups: "24-26 2026" may be a phone number, or a range and a year. */
  parts?: number[];
}

// One short list of currency signs, codes and words. It is not complete: an amount in a currency
// that is not here reads as a plain number.
const MONEY_SIGN = "[$€£¥₩₹₽₺₫฿₴₦₱]";
const MONEY_WORD =
  "(?:us ?)?(?:dollars?|bucks?)|euros?|pounds?|pesos?|dólar(?:es)?|yen|eur|usd|gbp|krw|jpy|cad|aud|mxn|chf|aed|sek|nok|dkk|kr|inr|cny|rub|brl";
const MONEY_AFTER = new RegExp(`^[\\s-]*(?:${MONEY_SIGN}|(?:${MONEY_WORD})(?!\\p{L})|원|유로|달러|엔)`, "iu");
const MONEY_BEFORE = new RegExp(`(?:${MONEY_SIGN}|(?<!\\p{L})(?:${MONEY_WORD}))\\p{M}*\\s*$`, "iu");
const PERCENT_AFTER = /^[\s-]*(?:%|(?:percent|per cent|pct|por ciento|pour cent|prozent)(?!\p{L})|퍼센트)/iu;
// After a space, 천, 만 and 억 are multipliers only in front of 원: "41 만 원" is money, "9 만나서" is not.
const MULTIPLIER = /^(?:\s*(k)(?!\p{L})|(천)|(만)|(억)|\s+(천)(?=\s*원)|\s+(만)(?=\s*원)|\s+(억)(?=\s*원))/iu;
const TIMES = [1_000, 1_000, 10_000, 100_000_000, 1_000, 10_000, 100_000_000];

const TIME = /(?<![\p{L}\d.,:])(\d{1,2})(?:([:.h])(\d{2}))?(?!\d)(h(?![\p{L}\d]))?\s?(a\.?m\b\.?|p\.?m\b\.?)?/giu;
const PHONE = /\+?\d(?:[ ().-]{0,2}\d){6,}/g;
const NUMBER = /\d+(?:[.,]\d+)*/g;
const blank = (text: string, { start, end }: Found): string => `${text.slice(0, start)}${" ".repeat(end - start)}${text.slice(end)}`;

function timesIn(text: string): NumberFound[] {
  return [...text.matchAll(TIME)].flatMap(({ 0: found, 1: hours = "", 2: separator, 3: mins = "0", 4: hourMark, 5: half, index }) => {
    const hour = Number(hours);
    const minute = Number(mins);
    if ((half === undefined && hourMark === undefined && separator !== ":" && separator !== "h") || hour > 24 || minute > 59) return [];
    const clock = (hour % 12) * 60 + minute;
    const minutes = half === undefined ? (hour > 12 ? [hour * 60 + minute] : [clock, clock + 720]) : [/^p/i.test(half) ? clock + 720 : clock];
    return [{ start: index, end: index + found.trimEnd().length, kind: "time" as const, value: minute === 0 ? hour : Number.NaN, minutes }];
  });
}

/** A number with its sign or unit: "$5", "5 euros", "10 %", "5만 원", "9k". */
function amountAt(text: string, { start, end }: Found, value: number): NumberFound {
  const scale = MULTIPLIER.exec(text.slice(end, end + 6));
  const scaled = scale === null ? value : value * (TIMES[scale.slice(1).findIndex((group) => group !== undefined)] ?? 1);
  const unitFrom = end + (scale?.[0].length ?? 0);
  const after = text.slice(unitFrom, unitFrom + 24).replace(/^\p{M}+/u, "");
  const before = MONEY_BEFORE.exec(text.slice(Math.max(0, start - 12), start));
  const unit = MONEY_AFTER.exec(after) ?? PERCENT_AFTER.exec(after);
  const kind = before !== null || MONEY_AFTER.test(after) ? "money" : PERCENT_AFTER.test(after) ? "percent" : "plain";
  return { start: start - (before?.[0].length ?? 0), end: unitFrom + (unit?.[0].length ?? 0), kind, value: scaled };
}

const SHARED_UNIT_BETWEEN = /^\s*(?:-|–|—|~|\/|,|&|to|a|or|and|o|y|e|ou|et|oder|und|또는)\s*$/iu;

/**
 * In "$12-15", "10 to 15%" and "5, 9 or 10% off" the sign or unit is written once and belongs
 * to every number in the list: a unit reaches back over the numbers before it, a sign forward.
 */
function sharingUnits(text: string, numbers: NumberFound[]): NumberFound[] {
  const joined = (a: NumberFound, b: NumberFound): boolean => SHARED_UNIT_BETWEEN.test(text.slice(a.end, b.start));
  const takes = (number: NumberFound, from: NumberFound | undefined, linked: boolean): NumberFound =>
    number.kind === "plain" && from !== undefined && (from.kind === "money" || from.kind === "percent") && linked ? { start: number.start, end: number.end, kind: from.kind, value: number.value } : number;
  const back = numbers.reduceRight<NumberFound[]>((done, number) => [takes(number, done[0], done[0] !== undefined && joined(number, done[0])), ...done], []);
  return back.reduce<NumberFound[]>((done, number) => {
    const before = done.at(-1);
    return [...done, takes(number, before, before !== undefined && joined(before, number))];
  }, []);
}

/**
 * Every number written in digits, read by value and not by spelling. Pass comparable text.
 * A run of seven or more digits with spaces, dots or dashes in it is one number, so a phone
 * number compares by its digits. Its groups are kept as `parts`, because the same run may be
 * a range and a year.
 */
export function numbersIn(text: string): NumberFound[] {
  // A sign or unit decides first: "$7:00" and "7:00%" are amounts, never times.
  const times = timesIn(text).map((time) => {
    const amount = amountAt(text, time, time.value);
    return amount.kind === "plain" ? time : amount;
  });
  const rest = times.reduce(blank, text);
  const phones = [...rest.matchAll(PHONE)].map(({ 0: found, index }) => {
    const amount = amountAt(text, { start: index, end: index + found.length }, Number(found.replace(/\D/g, "")));
    return amount.kind === "plain" ? { ...amount, parts: found.split(/\D+/).filter((group) => group !== "").map(Number) } : amount;
  });
  const others = [...phones.reduce(blank, rest).matchAll(NUMBER)].map(({ 0: found, index }) =>
    amountAt(text, { start: index, end: index + found.length }, Number(found.replace(/[.,](?=\d{3}(?!\d))/g, "").replace(",", ".")))
  );
  return sharingUnits(text, [...times, ...phones, ...others].sort((a, b) => a.start - b.start));
}

/** Whether a number in a draft is one the owner's note gave. Money and percentages only ever match their own kind; a time matches a time or a plain number. */
export function givenBy(number: NumberFound, noted: readonly NumberFound[]): boolean {
  if (number.kind === "money" || number.kind === "percent") return noted.some((known) => known.kind === number.kind && known.value === number.value);
  if (number.kind === "time") {
    return noted.some((known) =>
      known.kind === "time" ? known.minutes?.some((minute) => number.minutes?.includes(minute)) === true : known.kind === "plain" && known.value === number.value
    );
  }
  return noted.some((known) => known.value === number.value || known.parts?.includes(number.value) === true);
}
