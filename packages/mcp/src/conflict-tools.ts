import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  amountOf, identitySignals, isErasedMember, normalizedPhone,
  type GuestFacts, type GuestSnapshot, type GuestSummary
} from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, firstNameOf, guestText, inert, isGuestRef, type GuestRefs } from "./guest-text.js";
import { plainText } from "./plain-text.js";

const WHERE_RESULTS_GO = "Results go to the AI app you use and to whoever runs it.";
const NO_MERGE_WARNING =
  "Warning: No accounts are merged or modified by this tool. " +
  "A human must verify ownership (for example, order history or contact details in Admin) before changing or merging any account.";
const CLUSTERS_SHOWN = 25;

export type ConflictSignal = "shared_phone" | "shared_email" | "same_first_name";

export interface ConflictToolOptions {
  shareContactDetails: boolean;
  refs: GuestRefs;
}

export interface ConflictContext {
  snapshot: GuestSnapshot;
  summary: GuestSummary;
}

interface ConflictCluster {
  strength: "strong" | "weak";
  memberIds: string[];
  signals: ConflictSignal[];
  memberSignals: Map<string, ConflictSignal[]>;
}

const SIGNAL_ORDER: ConflictSignal[] = ["shared_email", "shared_phone", "same_first_name"];
const dateOf = (value: string | Date) =>
  new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(value));

function marketingAnswer({ status, marketingConsent, refused }: GuestFacts): "yes" | "no" | "not asked" | "by email only" {
  if (status === "closed" || marketingConsent === false || refused === "all") return "no";
  if (marketingConsent === undefined) return "not asked";
  return refused === "phone" ? "by email only" : "yes";
}

function heldBack(guest: GuestFacts): boolean {
  return guest.status === "closed" || guest.marketingConsent !== true || guest.refused !== undefined;
}

function displayName(guest: GuestFacts, erased: boolean): string {
  if (erased) return "No name on record";
  const first = firstNameOf(guest.name);
  return first ? guestText(first) : "No name on record";
}

function sortSignals(signals: Iterable<ConflictSignal>): ConflictSignal[] {
  const unique = new Set(signals);
  return SIGNAL_ORDER.filter((signal) => unique.has(signal));
}

function unusedRewardsByMember(snapshot: GuestSnapshot): Map<string, number> {
  const now = Date.parse(snapshot.generated_at);
  const counts = new Map<string, number>();
  for (const reward of snapshot.issued_rewards) {
    if (reward.status !== "issued") continue;
    if (reward.expires_at && Date.parse(reward.expires_at) <= now) continue;
    counts.set(reward.member_id, (counts.get(reward.member_id) ?? 0) + 1);
  }
  return counts;
}

function buildStrongClusters(
  sharedPhoneGroups: string[][],
  sharedEmailGroups: string[][],
  factsById: Map<string, GuestFacts>,
  erasedIds: Set<string>
): ConflictCluster[] {
  const adjacency = new Map<string, Set<string>>();
  const memberSignals = new Map<string, Set<ConflictSignal>>();
  const addSignal = (id: string, signal: ConflictSignal) => {
    const set = memberSignals.get(id);
    if (set) set.add(signal);
    else memberSignals.set(id, new Set([signal]));
  };
  const connectGroup = (group: string[], signal: ConflictSignal) => {
    const eligible = [...new Set(group)].filter((id) => factsById.has(id) && !erasedIds.has(id));
    if (eligible.length < 2) return;
    for (const id of eligible) {
      addSignal(id, signal);
      if (!adjacency.has(id)) adjacency.set(id, new Set());
    }
    const anchor = eligible[0]!;
    for (const id of eligible.slice(1)) {
      adjacency.get(anchor)!.add(id);
      adjacency.get(id)!.add(anchor);
    }
  };

  for (const group of sharedPhoneGroups) connectGroup(group, "shared_phone");
  for (const group of sharedEmailGroups) connectGroup(group, "shared_email");

  const visited = new Set<string>();
  const clusters: ConflictCluster[] = [];
  for (const start of [...adjacency.keys()].sort()) {
    if (visited.has(start)) continue;
    const queue = [start];
    const component: string[] = [];
    visited.add(start);
    while (queue.length > 0) {
      const current = queue.shift()!;
      component.push(current);
      for (const next of adjacency.get(current) ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
      }
    }
    component.sort();
    const firstNames = new Map<string, number>();
    for (const id of component) {
      const first = firstNameOf(factsById.get(id)?.name)?.toLowerCase();
      if (first) firstNames.set(first, (firstNames.get(first) ?? 0) + 1);
    }
    const perMember = new Map<string, ConflictSignal[]>();
    const allSignals = new Set<ConflictSignal>();
    for (const id of component) {
      const signals = new Set(memberSignals.get(id) ?? []);
      const first = firstNameOf(factsById.get(id)?.name)?.toLowerCase();
      if (first && (firstNames.get(first) ?? 0) > 1) signals.add("same_first_name");
      const sorted = sortSignals(signals);
      perMember.set(id, sorted);
      for (const signal of sorted) allSignals.add(signal);
    }
    clusters.push({
      strength: "strong",
      memberIds: component,
      signals: sortSignals(allSignals),
      memberSignals: perMember
    });
  }
  return clusters;
}

function buildWeakNameClusters(
  guests: GuestFacts[],
  erasedIds: Set<string>,
  strongClusters: ConflictCluster[]
): ConflictCluster[] {
  const byFirstName = new Map<string, string[]>();
  for (const guest of guests) {
    if (erasedIds.has(guest.memberId)) continue;
    const first = firstNameOf(guest.name)?.toLowerCase();
    if (!first) continue;
    const list = byFirstName.get(first);
    if (list) list.push(guest.memberId);
    else byFirstName.set(first, [guest.memberId]);
  }
  const strongSets = strongClusters.map((cluster) => new Set(cluster.memberIds));
  const weakClusters: ConflictCluster[] = [];
  for (const members of byFirstName.values()) {
    const unique = [...new Set(members)].sort();
    if (unique.length < 2) continue;
    // Skip redundant weak cluster when every member is already in the same strong cluster.
    if (strongSets.some((strong) => unique.every((id) => strong.has(id)))) continue;
    weakClusters.push({
      strength: "weak",
      memberIds: unique,
      signals: ["same_first_name"],
      memberSignals: new Map(unique.map((id) => [id, ["same_first_name"]]))
    });
  }
  return weakClusters;
}

function compareClusters(left: ConflictCluster, right: ConflictCluster, refs: GuestRefs): number {
  if (left.strength !== right.strength) return left.strength === "strong" ? -1 : 1;
  const rank = (signals: ConflictSignal[]) =>
    (signals.includes("shared_email") ? 4 : 0) + (signals.includes("shared_phone") ? 2 : 0) + (signals.includes("same_first_name") ? 1 : 0);
  const diff = rank(right.signals) - rank(left.signals);
  if (diff !== 0) return diff;
  if (right.memberIds.length !== left.memberIds.length) return right.memberIds.length - left.memberIds.length;
  return refs.refFor(left.memberIds[0]!).localeCompare(refs.refFor(right.memberIds[0]!));
}

function formatProfileLine(
  guest: GuestFacts,
  opts: {
    refs: GuestRefs;
    erased: boolean;
    applePrivateRelay: boolean;
    unusedRewards: number;
    signals?: ConflictSignal[];
  }
): string {
  const parts = [
    `${displayName(guest, opts.erased)} (reference ${opts.refs.refFor(guest.memberId)})`,
    `status: ${inert(guest.status)}`,
    `joined: ${dateOf(guest.joinedAt)}`,
    `Visits: ${guest.visits.length}`,
    `last visit: ${guest.lastVisitAt ? dateOf(guest.lastVisitAt) : "none"}`,
    `balance: ${amountOf(guest.balance.available, guest.balance.unit)}`,
    `Unused rewards: ${opts.unusedRewards}`,
    `Marketing messages: ${marketingAnswer(guest)}`,
    `apple_private_relay: ${opts.erased ? "false" : String(opts.applePrivateRelay)}`
  ];
  if (opts.signals && opts.signals.length > 0) parts.push(`match signals: ${opts.signals.join(", ")}`);
  return `- ${parts.join(" | ")}`;
}

function formatCluster(
  cluster: ConflictCluster,
  index: number,
  data: {
    factsById: Map<string, GuestFacts>;
    erasedIds: Set<string>;
    relayIds: Set<string>;
    unusedById: Map<string, number>;
    refs: GuestRefs;
  }
): string {
  const label = cluster.strength === "strong"
    ? `Cluster ${index + 1} (strong signal — ${cluster.signals.join(", ")})`
    : `Cluster ${index + 1} (weak signal — ${cluster.signals.join(", ")}; common first names collide and are not confirmed duplicates)`;
  const lines = cluster.memberIds.map((id) => formatProfileLine(data.factsById.get(id)!, {
    refs: data.refs,
    erased: data.erasedIds.has(id),
    applePrivateRelay: data.relayIds.has(id),
    unusedRewards: data.unusedById.get(id) ?? 0,
    signals: cluster.memberSignals.get(id) ?? cluster.signals
  }));
  return [label, ...lines].join("\n");
}

function matchGuests(
  summary: GuestSummary,
  query: string,
  erasedIds: Set<string>,
  options: ConflictToolOptions
): { found: GuestFacts[]; byReference: boolean; firstNameCaution: boolean } {
  const wanted = plainText(query).toLowerCase();
  if (!wanted) return { found: [], byReference: false, firstNameCaution: false };
  const byReference = isGuestRef(wanted);
  if (byReference) {
    return {
      found: summary.guests.filter((guest) => options.refs.refFor(guest.memberId) === wanted),
      byReference: true,
      firstNameCaution: false
    };
  }
  const firstName = firstNameOf(wanted) ?? "";
  const liveGuests = summary.guests.filter((guest) => !erasedIds.has(guest.memberId));
  const nameIn = (guest: GuestFacts) => firstNameOf(guest.name)?.toLowerCase() ?? "";
  const partial = firstName === "" ? [] : liveGuests.filter((guest) => nameIn(guest).includes(firstName));
  const exact = partial.filter((guest) => nameIn(guest) === firstName);
  const named = new Set(exact.length > 0 ? exact : partial);
  const wantedPhone = normalizedPhone(wanted);
  const byContact = (guest: GuestFacts) =>
    options.shareContactDetails
    && !heldBack(guest)
    && (
      wanted === plainText(guest.email).toLowerCase()
      || (wantedPhone !== "" && wantedPhone === normalizedPhone(guest.phone))
    );
  const found = liveGuests.filter((guest) => named.has(guest) || byContact(guest));
  return { found, byReference: false, firstNameCaution: named.size > 0 && /[\s,]/.test(wanted) };
}

export function checkAccountConflicts(
  snapshot: GuestSnapshot,
  summary: GuestSummary,
  options: ConflictToolOptions,
  query?: string
): string {
  const signals = snapshot.identity_signals ?? identitySignals(snapshot);
  const erasedIds = new Set(snapshot.members.filter(isErasedMember).map(({ member }) => member.member_id));
  const relayIds = new Set(signals.apple_private_relay.filter((id) => !erasedIds.has(id)));
  const factsById = new Map(summary.guests.map((guest) => [guest.memberId, guest]));
  const unusedById = unusedRewardsByMember(snapshot);

  const strongClusters = buildStrongClusters(signals.shared_phone_groups, signals.shared_email_groups, factsById, erasedIds);
  const weakClusters = buildWeakNameClusters(summary.guests, erasedIds, strongClusters);
  const allClusters = [...strongClusters, ...weakClusters].sort((left, right) => compareClusters(left, right, options.refs));

  const heading = `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, read-only duplicate account check.\n`;
  const renderData = { factsById, erasedIds, relayIds, unusedById, refs: options.refs };

  if (query !== undefined) {
    const { found, byReference, firstNameCaution } = matchGuests(summary, query, erasedIds, options);
    if (byReference && found.length === 0) {
      return [
        heading,
        "That guest reference is not from this session. References are made new each time the assistant connects. Call lip_check_account_conflicts without a guest, or look the guest up by first name.",
        "",
        NO_MERGE_WARNING
      ].join("\n");
    }
    if (found.length === 0) {
      return [
        heading,
        "No guest matches that reference or first name.",
        "",
        NO_MERGE_WARNING
      ].join("\n");
    }
    const matchedIds = new Set(found.map((guest) => guest.memberId));
    const relevant = allClusters.filter((cluster) => cluster.memberIds.some((id) => matchedIds.has(id)));
    const notes: string[] = [];
    if (firstNameCaution) notes.push("Matched by first name only. The last name was not checked, so make sure this is the right guest.");
    if (found.length > 1) notes.push(`Matched ${found.length} guests by that query. Showing candidate conflicts involving those profiles.`);

    if (relevant.length === 0) {
      return [
        heading,
        ...notes,
        "No conflicting profiles found for:",
        ...found.map((guest) => formatProfileLine(guest, {
          refs: options.refs,
          erased: erasedIds.has(guest.memberId),
          applePrivateRelay: relayIds.has(guest.memberId),
          unusedRewards: unusedById.get(guest.memberId) ?? 0
        })),
        "",
        NO_MERGE_WARNING
      ].join("\n");
    }

    const shown = relevant.slice(0, CLUSTERS_SHOWN);
    return [
      heading,
      ...notes,
      ...shown.map((cluster, index) => formatCluster(cluster, index, renderData)),
      ...(shown.length < relevant.length ? [`and ${relevant.length - shown.length} more candidate clusters.`] : []),
      "",
      "Email addresses, phone numbers, and internal IDs are not shown here. Use lip_guest or Admin to inspect permitted details.",
      NO_MERGE_WARNING
    ].join("\n");
  }

  if (allClusters.length === 0) {
    return [
      heading,
      "No candidate duplicate account clusters found (checked shared phone, shared email, and same first name).",
      "",
      NO_MERGE_WARNING
    ].join("\n");
  }

  const shown = allClusters.slice(0, CLUSTERS_SHOWN);
  return [
    heading,
    `Found ${strongClusters.length} strong-signal cluster(s) and ${weakClusters.length} weak-signal cluster(s).${shown.length < allClusters.length ? ` Showing the first ${shown.length}.` : ""}`,
    ...shown.map((cluster, index) => formatCluster(cluster, index, renderData)),
    "",
    "Email addresses, phone numbers, and internal IDs are not shown here. Use lip_guest or Admin to inspect permitted details.",
    NO_MERGE_WARNING
  ].join("\n");
}

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });

/** Read-only duplicate account / identity conflict lookup tool. Never merges or modifies accounts. */
export function registerConflictTools(
  server: McpServer,
  options: ConflictToolOptions,
  load: () => Promise<ConflictContext>
): void {
  server.registerTool(
    "lip_check_account_conflicts",
    {
      description: `Read-only lookup for candidate duplicate accounts or identity conflicts (shared phone, shared email, or same first name as a weak signal). Flags Apple Private Relay addresses as a boolean only and never exposes raw email addresses, phone numbers, or internal IDs. Never merges or modifies accounts; a human must verify ownership before changing anything. ${WHERE_RESULTS_GO}`,
      inputSchema: z.object({
        guest: z.string().max(200).optional()
          .describe("Optional ephemeral reference or first name (email/phone only when contact details are enabled for opted-in guests). Omit to scan for all candidate clusters.")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ guest }) => {
      const { snapshot, summary } = await load();
      return text(checkAccountConflicts(snapshot, summary, options, guest));
    }
  );
}
