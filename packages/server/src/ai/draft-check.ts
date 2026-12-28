import { PLACEHOLDER, comparable, givenBy, linksIn, nameSpans, numbersIn, shownBody, shownLine, wholeName, within, withoutNames, type NumberFound } from "./draft-text.js";
import type { AiObjectProblem } from "./structured.js";
import type { GuestDraftFacts } from "./guest-draft.js";

export const AI_GUEST_DRAFT_SUBJECT_LIMIT = 120;
export const AI_GUEST_DRAFT_BODY_LIMIT = 1500;

/**
 * Shown with every draft, whatever the draft says and whatever was or was not noticed in it.
 * The check below is a net for a few things code can decide. It never finds a draft safe.
 */
export const AI_GUEST_DRAFT_NOTICE = "Read this before sending. The app catches only some made-up amounts and links.";

export interface GuestDraftCheckContext {
  restaurantName: string;
  facts: GuestDraftFacts;
  /** What the owner typed for this message, and nothing else. */
  ownerNote?: string | undefined;
  /** The names of the restaurant's other rewards: the ones the facts do not show for this guest. Never sent to a model. */
  otherRewardNames: readonly string[];
}

type Refusal = "draft_too_long" | "draft_blank" | "draft_link" | "draft_number" | "draft_other_reward";
const refused = (kind: Refusal, problem: string): AiObjectProblem => ({ problem, kind });

const oneSpace = (text: string): string => text.replace(/\s+/g, " ");

/**
 * Refuses a draft only for what code can decide in any language: an empty or overlong text,
 * a blank left unfilled, a link the owner did not give, a number or an amount that is in
 * neither the facts nor the owner's note, and another reward's name.
 *
 * Links and numbers are looked for in the whole text. The restaurant's name and the guest's
 * reward excuse only what lies wholly inside them: "Eats.NYC" may be named, "eats.nyc/pay"
 * may not, and a restaurant called "21" does not allow "21% off".
 *
 * Numbers are compared by value, so "7pm" is "19:00" and "5만원" is "50,000원". A price or a
 * percentage must be in the note as one. A guest's visit and day counts allow that plain
 * number and nothing else: 41 days never allow "41 euros", "41%" or "41k".
 *
 * Nothing here reads words. An offer, a day or a deadline written out in words is never
 * refused, in any language; guestDraftMentions lists the few that a short English list knows.
 * docs/ai-drafting.md lists what this check is known to miss.
 */
export function findGuestDraftProblem(draft: { subject: string; body: string }, context: GuestDraftCheckContext): AiObjectProblem | undefined {
  if (draft.subject.length > AI_GUEST_DRAFT_SUBJECT_LIMIT || draft.body.length > AI_GUEST_DRAFT_BODY_LIMIT) {
    return refused("draft_too_long", "It was too long. Keep the subject to one short line and the body under 900 characters.");
  }
  // Read exactly what would be shown: a character that is taken out of the result must not hide anything from the check.
  const subject = shownLine(draft.subject);
  const body = shownBody(draft.body);
  if (subject === "" || body === "") return { problem: "The subject or the body was empty.", kind: "malformed" };

  const { facts } = context;
  const note = comparable(context.ownerNote ?? "");
  const text = comparable(`${subject}\n${body}`);
  const names = nameSpans(text, [context.restaurantName, facts.reward?.name ?? ""].map(comparable));
  const blanks = [...text.matchAll(PLACEHOLDER)].filter(({ 0: found, index }) => !note.includes(found) && !within({ start: index, end: index + found.length }, names));
  if (blanks.length > 0) return refused("draft_blank", "It left a blank or a placeholder in the text. Write finished text.");

  const links = new Set(linksIn(note).map(({ value }) => value));
  if (linksIn(text).some((link) => !links.has(link.value) && !within(link, names))) {
    return refused("draft_link", "It included a link, a web address or an email address that is not in the owner's note. Leave it out.");
  }

  const noted = numbersIn(note);
  const counts = new Set([facts.visitCount, facts.daysSinceLastVisit, facts.reward?.remaining]);
  const given = (number: NumberFound): boolean => (number.kind === "plain" && counts.has(number.value)) || givenBy(number, noted) || within(number, names);
  // A long run of digits passes as the one number it spells, or when each of its groups was given.
  const allowed = (number: NumberFound): boolean => given(number) || number.parts?.every((value) => given({ start: number.start, end: number.end, kind: "plain", value })) === true;
  if (!numbersIn(text).every(allowed)) {
    return refused("draft_number", "It used a number, a time, a price or a percentage that is not in the facts or the owner's note. Use only the ones given.");
  }

  // A one-word reward such as "Coffee" is an ordinary word too, so only names of two words or more are looked for.
  const others = context.otherRewardNames.map((name) => oneSpace(comparable(name)).trim()).filter((name) => name.includes(" "));
  // The guest's own reward may hold another reward's name, as "Free Coffee Refill" holds "Free Coffee".
  const flat = oneSpace(text);
  const own = nameSpans(flat, [oneSpace(comparable(facts.reward?.name ?? "")).trim()]);
  const named = (name: string): boolean => [...flat.matchAll(wholeName(name))].some(({ 0: found, index }) => !within({ start: index, end: index + found.length }, own));
  if (others.some((name) => named(name) && !wholeName(name).test(oneSpace(note)))) {
    return refused("draft_other_reward", "It named a reward that the facts do not show for this guest. Name only the reward in the facts.");
  }
  return undefined;
}

const COUNT_WORD = "(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|fifty|half|zero|no)";
/**
 * The one small word list. It is English, it is a judgement call, and it only ever adds a
 * notice: wording that looks like an offer, a day or a deadline, or a reward being ready.
 */
const MENTIONS = new RegExp(
  "(?<![\\p{L}\\p{N}])(?:" +
    "free|on the house|on us|complimentary|discount\\w{0,6}|coupons?|vouchers?|deals?|gifts?|bonus|half price|offers?|treat|gratis|" +
    `${COUNT_WORD}(?: hundred| thousand)? (?:euros?|dollars?|bucks|pounds|percent|per cent|charge|cost)|` +
    "(?:mon|tues|wednes|thurs|fri|satur|sun)days?|today|tonight|tomorrow|(?:this|next) week(?:end)?|expires?|deadline|last chance|" +
    "(?:is|are) (?:ready|waiting)|waiting for you|redeem|claim|earned" +
    ")(?![\\p{L}\\p{N}])",
  "giu"
);
const MOST_MENTIONS = 12;

/** What the list finds in a text, in small letters, each once. Hidden characters do not hide a word from it. */
export function mentionsIn(text: string): string[] {
  const found = [...comparable(text).matchAll(MENTIONS)].map(([phrase]) => phrase.toLowerCase());
  return [...new Set(found)].slice(0, MOST_MENTIONS);
}

/**
 * The short phrases in a draft that look like an offer, a day or a reward being ready, for
 * the owner to look at. The owner's own names are left out, so a reward called "Free Coffee"
 * is not listed. An empty list means only that this short English list matched nothing. It
 * must never be shown as "nothing found" or as a sign that the draft is safe.
 */
export function guestDraftMentions(draft: { subject: string; body: string }, context: Pick<GuestDraftCheckContext, "restaurantName" | "facts">): string[] {
  if (draft.subject.length > AI_GUEST_DRAFT_SUBJECT_LIMIT || draft.body.length > AI_GUEST_DRAFT_BODY_LIMIT) return [];
  const ownNames = [context.restaurantName, context.facts.reward?.name ?? ""].map(comparable);
  return mentionsIn(withoutNames(comparable(`${shownLine(draft.subject)}\n${shownBody(draft.body)}`), ownNames));
}

/** Whether a short piece of text from outside, such as a guest's first name, carries a link or offer wording. */
export const carriesLinkOrOffer = (text: string): boolean => linksIn(comparable(text)).length > 0 || mentionsIn(text).length > 0;
