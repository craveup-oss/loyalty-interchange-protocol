import type { GuestDraftFacts, GuestMessageDraft } from "./guest-draft.js";

export const AI_GUEST_DRAFT_SUBJECT_LIMIT = 120;
export const AI_GUEST_DRAFT_BODY_LIMIT = 1500;

export interface GuestDraftCheckContext {
  restaurantName: string;
  facts: GuestDraftFacts;
}

const PLACEHOLDER =
  /\{\{[^}]*\}\}|\$\{[^}]*\}|\{[A-Za-z_ ]{1,30}\}|\[[^\]\n]{1,40}\]|<[^>\n]{1,40}>|%[A-Za-z_]{2,}%|\b(?:FIRST_?NAME|GUEST_?NAME|NAME_HERE|TBD|XXX+)\b|_{3,}/;
const MARKUP = /\*\*|__|`|^#{1,6}\s|\]\(/m;
const LINK = /https?:\/\/|\bwww\.|\S@\S/i;
const MONEY = /[$€£¥₩%]/;
const NUMBER = /\d[\d,.]*/g;
/** Everyday phrases that contain an offer or deadline word without meaning one. */
const HARMLESS = /\b(?:feel free|count on us|treat yourself|until next time|until then|until we see you)\b/gi;
const OFFER =
  /\b(?:free|freebies?|complimentary|on the house|on us|our treat|treats?|discount\w*|coupons?|vouchers?|promo\w*|deals?|offers?|offering|bonus\w*|gift\w*|giveaways?|bogo|buy one|two for one|2 for 1|half[- ]price|half off|percent|per cent|cash ?back|credit|no charge|at no cost|(?:double|triple|extra) (?:points?|stamps?|visits?))\b/i;
const REWARD_TALK =
  /\b(?:rewards?|earn(?:ed|ing|s)?|redeem\w*|claim\w*|unlock\w*|prizes?|perks?|loyalty|points|stamps?|punch card|waiting for you|(?:is|are|'s) (?:waiting|ready))\b|\d point\b/i;
const READY_TALK = /\b(?:(?:is|are|'s) (?:waiting|ready)|waiting for you|redeem\w*|claim\w*|you(?:'ve| have) (?:earned|unlocked|won))\b/i;
const WHEN =
  /\b(?:(?:mon|tues|wednes|thurs|fri|satur|sun)days?|tomorrow|tonight|this (?:week|weekend|month)|next (?:week|weekend|month)|expir\w*|deadline|valid (?:until|through|till|for)|until|ends? (?:on|soon|this|next)|limited[- ]time|today only|only today|last chance|while (?:supplies|stocks?) last|hurry|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? \d)/i;

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The text with the names it is allowed to use taken out, so they cannot look like offers or dates. */
function withoutNames(text: string, names: string[]): string {
  return [...names]
    .filter((name) => name !== "")
    .sort((a, b) => b.length - a.length)
    .reduce((rest, name) => rest.replace(new RegExp(escaped(name), "gi"), " "), text);
}

/**
 * Checks a draft against the locked rules in code, because a prompt alone cannot be
 * trusted to hold. Returns what is wrong, in words that can be sent back to the model, or
 * nothing when the draft may be shown to the owner. It leans towards rejecting: a wrongly
 * rejected draft only means the standard message is used instead.
 */
export function findGuestDraftProblem(draft: GuestMessageDraft, { restaurantName, facts }: GuestDraftCheckContext): string | undefined {
  const subject = draft.subject.trim();
  const body = draft.body.trim();
  if (subject === "" || body === "" || subject.includes("\n") || subject.length > AI_GUEST_DRAFT_SUBJECT_LIMIT || body.length > AI_GUEST_DRAFT_BODY_LIMIT) {
    return "The subject must be one short line and the body must not be empty or long.";
  }
  const whole = `${subject}\n${body}`.replace(/[\u2018\u2019]/g, "'");
  if (PLACEHOLDER.test(whole) || MARKUP.test(whole)) return "It left a placeholder or formatting marks in the text. Write plain finished text.";
  if (LINK.test(whole)) return "It included a link or an address. Leave those out.";

  const reward = facts.reward;
  const named = reward !== undefined && whole.toLowerCase().includes(reward.name.toLowerCase());
  const text = withoutNames(whole, [restaurantName, facts.firstName ?? "", reward?.name ?? ""]).replace(HARMLESS, " ");

  const known = new Set([facts.visitCount, facts.daysSinceLastVisit, reward?.remaining].filter((value) => value !== undefined).map(String));
  const numbers = (text.match(NUMBER) ?? []).map((found) => found.replace(/[.,]+$/, "").replace(/,/g, ""));
  if (numbers.some((found) => !known.has(found))) return "It used a number that is not in the facts. Use only the numbers given.";
  if (MONEY.test(text) || OFFER.test(text)) {
    return "It mentioned a price, a discount, a free item or another offer that is not in the facts. Remove it.";
  }
  if (REWARD_TALK.test(text)) {
    if (reward === undefined) return "It talked about a reward, but the facts have none. Do not mention rewards.";
    if (!named) return "It talked about a reward without using the reward's exact name from the facts.";
  }
  if (reward !== undefined && reward.remaining > 0 && READY_TALK.test(text)) {
    return "It said the reward is ready, but the facts say the guest has not reached it yet.";
  }
  if (WHEN.test(text)) return "It mentioned a day, a date or a deadline that is not in the facts. Remove it.";
  return undefined;
}
