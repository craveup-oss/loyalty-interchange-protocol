import { PLACEHOLDER, comparable, linksIn, numbersIn, shownBody, shownLine, wholeName, withoutNames } from "./draft-text.js";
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
  /**
   * The names of the restaurant's other rewards: the ones the facts do not show for this
   * guest. Never sent to a model. Without them, no draft is refused for naming a reward.
   */
  otherRewardNames?: readonly string[] | undefined;
}

const rejected = (problem: string): AiObjectProblem => ({ problem, kind: "draft_rejected" });

/**
 * Refuses a draft only for what code can decide in any language: an empty or overlong text,
 * a blank left unfilled, a link the owner did not give, a number or an amount that is in
 * neither the facts nor the owner's note, and a reward the facts do not show for this guest.
 *
 * An amount is compared as an amount: a price or a percentage must be in the note as one, so
 * 41 days since the last visit do not allow "41 euros". Any other number may come from the
 * facts or from anywhere in the note, which is how the note's dates, times and counts pass.
 *
 * Nothing here reads words. An offer, a day or a deadline written out in words is never
 * refused, in any language; guestDraftMentions lists the few that a short English list knows.
 */
export function findGuestDraftProblem(draft: { subject: string; body: string }, context: GuestDraftCheckContext): AiObjectProblem | undefined {
  if (draft.subject.length > AI_GUEST_DRAFT_SUBJECT_LIMIT || draft.body.length > AI_GUEST_DRAFT_BODY_LIMIT) {
    return rejected("It was too long. Keep the subject to one short line and the body under 900 characters.");
  }
  // Read exactly what would be shown: a character that is taken out of the result must not hide anything from the check.
  const subject = shownLine(draft.subject);
  const body = shownBody(draft.body);
  if (subject === "" || body === "") return { problem: "The subject or the body was empty.", kind: "malformed" };

  const { facts } = context;
  const ownNames = [context.restaurantName, facts.reward?.name ?? ""].map(comparable);
  const note = comparable(context.ownerNote ?? "");
  const text = withoutNames(comparable(`${subject}\n${body}`), ownNames);
  if (PLACEHOLDER.test(text)) return rejected("It left a blank or a placeholder in the text. Write finished text.");

  const given = linksIn(note);
  if (linksIn(text).some((link) => !given.includes(link))) {
    return rejected("It included a link, a web address or an email address that is not in the owner's note. Leave it out.");
  }

  const known = numbersIn(withoutNames(note, ownNames));
  const counts = new Set([facts.visitCount, facts.daysSinceLastVisit, facts.reward?.remaining].filter((value) => value !== undefined).map(String));
  const holds = ({ value, kind }: { value: string; kind: string }): boolean =>
    kind === "plain" ? counts.has(value) || known.some((number) => number.value === value) : known.some((number) => number.value === value && number.kind === kind);
  if (!numbersIn(text).every(holds)) {
    return rejected("It used a number, a price or a percentage that is not in the facts or the owner's note. Use only the ones given, exactly as given.");
  }

  const others = (context.otherRewardNames ?? []).map(comparable).filter((name) => name.trim().length >= 3);
  if (others.some((name) => wholeName(name).test(text) && !wholeName(name).test(note))) {
    return rejected("It named a reward that the facts do not show for this guest. Name only the reward in the facts.");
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
export function carriesLinkOrOffer(text: string): boolean {
  return linksIn(comparable(text)).length > 0 || mentionsIn(text).length > 0;
}
