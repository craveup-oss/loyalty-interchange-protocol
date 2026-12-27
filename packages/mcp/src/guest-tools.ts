import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  amountOf, attentionKinds, calendarDays, guestAdvice, kindLabels,
  type AttentionKind, type GuestFacts, type GuestSummary
} from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, firstNameOf, guestText, inert, isGuestRef, type GuestRefs } from "./guest-text.js";

const WHERE_RESULTS_GO = "Results go to the AI app you use and to whoever runs it.";
const MOST_LISTED = 100;
const LISTED_BY_DEFAULT = 25;
const MATCHES_SHOWN = 25;
const VISITS_SHOWN = 10;

export interface GuestToolOptions {
  shareContactDetails: boolean;
  refs: GuestRefs;
}

const count = (amount: number, one: string, many: string) => `${new Intl.NumberFormat("en-US").format(amount)} ${amount === 1 ? one : many}`;
const dateOf = (value: string | Date) =>
  new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(value));

function nameOf({ name }: GuestFacts): string {
  const first = firstNameOf(name);
  return first ? guestText(first) : "No name on record";
}

/** A guest is named by first name and a reference for this session, never by their ID. */
const labelOf = (guest: GuestFacts, { refs }: GuestToolOptions) => `${nameOf(guest)} (reference ${refs.refFor(guest.memberId)})`;

function marketingOf({ status, marketingConsent, emailRefused, phoneRefused }: GuestFacts): { answer: "yes" | "no" | "not asked" | "by email only"; note: string } {
  if (status === "closed") return { answer: "no", note: "Closed accounts get no marketing messages." };
  if (marketingConsent === false) return { answer: "no", note: "No permission for marketing messages." };
  if (emailRefused) return { answer: "no", note: "Another guest with the same email address said no." };
  if (marketingConsent === undefined) return { answer: "not asked", note: "No marketing permission on record. Ask before sending offers." };
  return phoneRefused
    ? { answer: "by email only", note: "Another guest with the same phone number said no, so do not text or call with offers." }
    : { answer: "yes", note: "Agreed to marketing messages." };
}

function daysSince(value: string, at: Date): string {
  const days = calendarDays(new Date(value), at);
  if (days <= 0) return "today";
  return days === 1 ? "yesterday" : `${days} days ago`;
}

export function worthALook(summary: GuestSummary, options: GuestToolOptions, kind: AttentionKind | undefined, limit: number): string {
  const found = summary.attention.filter(({ attention }) => kind === undefined || attention.kind === kind);
  const heading = `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, by the same rules as Admin Home.\n`;
  if (found.length === 0) {
    return `${heading}\n${kind
      ? `Nobody is under "${kindLabels[kind]}" right now.`
      : "Nobody needs a nudge right now. Guests show up here when they go quiet, get close to a reward, or forget to use one."}`;
  }
  const shown = found.slice(0, limit);
  return [
    heading,
    `${count(found.length, "guest is", "guests are")} worth a look${kind ? ` under "${kindLabels[kind]}"` : ""}.${shown.length < found.length ? ` Showing the first ${shown.length}.` : ""}`,
    ...shown.map((guest, index) =>
      `${index + 1}. ${labelOf(guest, options)}. ${kindLabels[guest.attention.kind]}: ${guest.attention.reason}. Marketing messages: ${marketingOf(guest).answer}.`),
    "",
    "Marketing messages may go only to guests marked yes, and only by email to those marked by email only. No tool here sends anything; the owner does that in Admin.",
    "For one guest, call lip_guest with the reference. References work until the assistant reconnects."
  ].join("\n");
}

const emailKey = (value: string | undefined) => value?.trim().toLowerCase() || undefined;
const phoneKey = (value: string | undefined) => value?.replace(/\D/g, "") || undefined;
const shares = (mine: string | undefined, theirs: string | undefined) => mine !== undefined && mine === theirs;
/** As in Admin: a comma or bracket could add a second person to an email. */
const ONE_ADDRESS = /^[^\s,;:<>()"@]+@[^\s,;:<>()"@]+$/;

/** Why a guest's contact details stay out of a result, if they do. */
function heldBack(guest: GuestFacts): string | undefined {
  if (guest.status === "closed" || guest.marketingConsent !== true) return "This guest has not agreed to marketing messages.";
  return guest.emailRefused || guest.phoneRefused
    ? "Another guest with the same email address or phone number said no to marketing messages."
    : undefined;
}

function contactLines(guest: GuestFacts, { shareContactDetails }: GuestToolOptions): string[] {
  if (!shareContactDetails) return ["Contact details: not shared. The owner can turn them on for the assistant."];
  const reason = heldBack(guest);
  if (reason) return [`Contact details: held back. ${reason} The owner can see them in Admin.`];
  const written = (value: string | undefined) => value ? guestText(value) : "none on record";
  return [
    `Full name: ${written(guest.name)}`,
    `Email: ${guest.email && !ONE_ADDRESS.test(guest.email.trim()) ? "not one plain address. The owner can see it in Admin." : written(guest.email)}`,
    `Phone: ${written(guest.phone)}`,
    `Birth date: ${guest.birthDate && /^\d{4}-\d{2}-\d{2}$/.test(guest.birthDate) ? guest.birthDate : written(guest.birthDate)}`
  ];
}

function describeGuest(guest: GuestFacts, summary: GuestSummary, options: GuestToolOptions, caution: string[]): string {
  const { visits, firstVisitAt, lastVisitAt, usualGapDays, next, ready, balance } = guest;
  const advice = guestAdvice(guest, summary.at);
  const marketing = marketingOf(guest);
  const visited = firstVisitAt && lastVisitAt
    ? ` First visit ${dateOf(firstVisitAt)}. Last visit ${dateOf(lastVisitAt)} (${daysSince(lastVisitAt, summary.at)}).${usualGapDays ? ` Usually comes every ${usualGapDays === 1 ? "day" : `${usualGapDays} days`}.` : ""}`
    : "";
  return [
    `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, by the same rules as Admin Members.\n`,
    ...caution,
    `Guest: ${labelOf(guest, options)}`,
    `Account: ${inert(guest.status)}. Joined ${dateOf(guest.joinedAt)}.`,
    `What to know: ${advice.title}. ${advice.detail}`,
    `Visits: ${visits.length}.${visited}`,
    next
      ? `Reward progress: ${new Intl.NumberFormat("en-US").format(next.have)} of ${amountOf(next.need, balance.unit)} toward ${next.name}.`
      : `Reward progress: has ${amountOf(balance.available, balance.unit)}. There is no further reward to work toward.`,
    `Rewards ready to use: ${ready.length > 0 ? ready.join(", ") : "none"}.`,
    `Marketing messages: ${marketing.answer}. ${marketing.note}`,
    ...(visits.length > 0
      ? [`Recent visits, newest first: ${visits.slice(-VISITS_SHOWN).reverse().map(({ at, earned }) => `${dateOf(new Date(at))} (earned ${amountOf(earned, balance.unit)})`).join("; ")}.`]
      : []),
    ...contactLines(guest, options)
  ].join("\n");
}

export function oneGuest(summary: GuestSummary, query: string, options: GuestToolOptions): string {
  const wanted = query.trim().toLowerCase();
  const none = "No guest matches that reference or first name. For guests worth a look, call lip_guests_worth_a_look.";
  if (!wanted) return none;
  const byReference = isGuestRef(wanted);
  // Only what a result may show can be searched, so a search cannot test a last name or a held-back address.
  const [firstWord = "", ...otherWords] = inert(wanted).split(" ");
  const nameIn = ({ name }: GuestFacts) => firstNameOf(name)?.toLowerCase() ?? "";
  const partial = byReference || firstWord === "" ? [] : summary.guests.filter((guest) => nameIn(guest).includes(firstWord));
  const exact = partial.filter((guest) => nameIn(guest) === firstWord);
  const named = new Set(exact.length > 0 ? exact : partial);
  const byContact = (guest: GuestFacts) => options.shareContactDetails && !heldBack(guest)
    && (shares(emailKey(wanted), emailKey(guest.email)) || shares(phoneKey(wanted), phoneKey(guest.phone)));
  const found = summary.guests.filter((guest) => byReference
    ? options.refs.refFor(guest.memberId) === wanted
    : named.has(guest) || byContact(guest));
  if (byReference && found.length === 0) {
    return "That guest reference is not from this session. References are made new each time the assistant connects. Ask for the list again with lip_guests_worth_a_look, or look the guest up by name.";
  }
  if (found.length === 0) return none;
  // Said whether or not the last name is right, so it tells the assistant nothing about it.
  const caution = named.size > 0 && otherWords.length > 0
    ? ["Matched by first name only. The last name was not checked, so make sure this is the right guest."]
    : [];
  if (found.length === 1) return describeGuest(found[0]!, summary, options, caution);
  return [
    `${GUEST_TEXT_NOTICE}\n`,
    ...caution,
    `${found.length} guests match. Which one?`,
    ...found.slice(0, MATCHES_SHOWN).map((guest) => `- ${labelOf(guest, options)}, ${count(guest.visits.length, "visit", "visits")}${guest.lastVisitAt ? `, last visit ${dateOf(guest.lastVisitAt)}` : ""}`),
    ...(found.length > MATCHES_SHOWN ? [`and ${found.length - MATCHES_SHOWN} more.`] : []),
    "Call lip_guest again with one reference."
  ].join("\n");
}

export function weekCompared({ at, week, weeks, counts }: GuestSummary): string {
  const difference = week.visits - week.previousVisits;
  const change = difference === 0
    ? "The last 7 days are the same."
    : `The last 7 days are ${difference > 0 ? "up" : "down"} by ${count(Math.abs(difference), "visit", "visits")}.`;
  return [
    `As of ${dateOf(at)}, by the same rules as Admin Home. This result holds counts only, no guest details.\n`,
    week.visits === 0
      ? "Last 7 days: no visits."
      : `Last 7 days: ${count(week.visits, "visit", "visits")} by ${count(week.guests, "guest", "guests")}. ${week.returning} of those guests had been before.`,
    `The 7 days before that: ${count(week.previousVisits, "visit", "visits")}. ${change}`,
    "Visits by week, oldest first:",
    ...weeks.map(({ startsAt, first, returning }, index) =>
      `- ${index === weeks.length - 1 ? "Last 7 days" : `Week from ${dateOf(startsAt)}`}: ${first} first, ${returning} return`),
    `Worth a look right now: ${counts["one-away"]} almost there, ${counts.quiet} gone quiet, ${counts["reward-ready"]} with a reward waiting. For who, call lip_guests_worth_a_look.`
  ].join("\n");
}

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });

/** Read-only tools for an owner's everyday questions about guests. */
export function registerGuestTools(server: McpServer, options: GuestToolOptions, guests: () => Promise<GuestSummary>): void {
  server.registerTool(
    "lip_guests_worth_a_look",
    {
      description: `List the guests a message or a hello could bring back, and why: close to a reward, gone quiet, or holding a reward they have not used. Uses the same rules as Admin Home. Read-only. Gives first name, visit facts, reward progress and each guest's marketing yes or no; never a guest ID, email address, phone number or birth date. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({
        kind: z.enum(attentionKinds as [AttentionKind, ...AttentionKind[]]).optional()
          .describe("Only one kind: one-away (close to a reward), quiet (stopped coming), reward-ready (has an unused reward)"),
        limit: z.number().int().min(1).max(MOST_LISTED).optional().describe(`How many guests to list. ${LISTED_BY_DEFAULT} unless set`)
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ kind, limit }) => text(worthALook(await guests(), options, kind, limit ?? LISTED_BY_DEFAULT))
  );

  server.registerTool(
    "lip_guest",
    {
      description: `Show one guest's visits, reward progress and marketing answer, as Admin Members does. Read-only. Gives the first name and a reference that works until the assistant reconnects, never the guest's ID. Email address, phone number and birth date are left out unless the restaurant owner turned them on for the assistant, and then only for guests who agreed to marketing. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({
        guest: z.string().max(200).describe("A reference from lip_guests_worth_a_look, or a first name")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ guest }) => text(oneGuest(await guests(), guest, options))
  );

  server.registerTool(
    "lip_week_summary",
    {
      description: `Compare visits in the last 7 days with the 7 days before, and show eight weeks of first and return visits, as Admin Home does. Read-only. Counts only, no guest details. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true }
    },
    async () => text(weekCompared(await guests()))
  );
}
