import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  amountOf, identitySignals, isErasedMember, normalizedPhone,
  type GuestFacts, type GuestSnapshot, type GuestSummary
} from "./guest-rules.js";
import { GUEST_TEXT_NOTICE, firstNameOf, guestText, inert, isGuestRef, type GuestRefs } from "./guest-text.js";
import { addressesIn, plainText } from "./plain-text.js";

const WHERE_RESULTS_GO = "Results go to the AI app you use and to whoever runs it.";
const NO_MERGE_WARNING =
  "Warning: No accounts are merged or modified by this tool. " +
  "A human must verify ownership (for example, order history or contact details in Admin) before changing or merging any account.";
const OPT_OUT_NOTE =
  "Note: Marketing opt-out propagation is one hop (direct shared email or phone); in an indirectly linked cluster, accounts can show both \"yes\" and \"no\".";
const CONTACT_SHARING_OMISSION_NOTE =
  "When contact sharing is on, guests who have not agreed to marketing are omitted from email/phone conflict checks to protect their contact details. Review them in Admin or turn contact sharing off to scan everyone.";
const CLUSTERS_SHOWN = 25;
const MAX_MEMBERS_PER_CLUSTER = 25;
const MAX_PROFILES_TOTAL = 100;
const MAX_EDGES_SHOWN = 25;
const MAX_EXACT_CLIQUE_SIZE = 64;

export type ConflictSignal = "shared_phone" | "shared_email" | "same_first_name";
type StrongBaseSignal = "shared_phone" | "shared_email";

export interface ConflictToolOptions {
  shareContactDetails: boolean;
  refs: GuestRefs;
}

export interface ConflictContext {
  snapshot: GuestSnapshot;
  summary: GuestSummary;
}

interface DirectGroup {
  members: string[];
  signal: StrongBaseSignal;
}

interface ConflictCluster {
  strength: "strong" | "weak";
  memberIds: string[];
  strongSignals: ConflictSignal[];
  weakSignals: ConflictSignal[];
  transitive: boolean;
  groups: DirectGroup[];
  memberSignals: Map<string, ConflictSignal[]>;
}

type RefOf = (memberId: string) => string;

const STRONG_ORDER: ConflictSignal[] = ["shared_email", "shared_phone"];
const SIGNAL_ORDER: ConflictSignal[] = [...STRONG_ORDER, "same_first_name"];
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

function makeRefCache(refs: GuestRefs): RefOf {
  const cache = new Map<string, string>();
  return (memberId: string) => {
    let ref = cache.get(memberId);
    if (ref === undefined) {
      ref = refs.refFor(memberId);
      cache.set(memberId, ref);
    }
    return ref;
  };
}

function unusedRewardsByMember(snapshot: GuestSnapshot): Map<string, number> {
  const now = Date.parse(snapshot.generated_at);
  const counts = new Map<string, number>();
  for (const reward of snapshot.issued_rewards) {
    if (reward.status !== "issued") continue;
    // Unreadable expires_at fails `> now`, matching guest-rules.ts.
    if (reward.expires_at && !(Date.parse(reward.expires_at) > now)) continue;
    counts.set(reward.member_id, (counts.get(reward.member_id) ?? 0) + 1);
  }
  return counts;
}

/** Checks whether every pair in a component shares at least one group without enumerating all pairs. */
function isTransitiveComponent(component: string[], groups: DirectGroup[]): boolean {
  const size = component.length;
  if (size <= 2 || groups.length <= 1) return false;
  if (groups.some((group) => group.members.length === size)) return false;
  // Above this size, conservatively avoid any quadratic peer scan.
  if (size > MAX_EXACT_CLIQUE_SIZE) return true;

  const indexById = new Map(component.map((id, index) => [id, index]));
  const memberGroups: number[][] = Array.from({ length: size }, () => []);
  for (let g = 0; g < groups.length; g++) {
    for (const id of groups[g]!.members) {
      const idx = indexById.get(id);
      if (idx !== undefined) memberGroups[idx]!.push(g);
    }
  }

  // Check members with the fewest groups first so leaf/bridge nodes fail immediately.
  const order = Array.from({ length: size }, (_, i) => i)
    .sort((left, right) => memberGroups[left]!.length - memberGroups[right]!.length);
  const seen = new Int32Array(size);
  let stamp = 0;
  for (const i of order) {
    const groupIndices = memberGroups[i]!;
    let maxPeers = 0;
    for (const g of groupIndices) maxPeers += groups[g]!.members.length - 1;
    if (maxPeers < size - 1) return true;

    stamp++;
    seen[i] = stamp;
    let peers = 0;
    for (const g of groupIndices) {
      for (const peerId of groups[g]!.members) {
        const peerIndex = indexById.get(peerId)!;
        if (seen[peerIndex] !== stamp) {
          seen[peerIndex] = stamp;
          peers++;
        }
      }
    }
    if (peers < size - 1) return true;
  }
  return false;
}

function buildStrongClusters(
  sharedPhoneGroups: string[][],
  sharedEmailGroups: string[][],
  factsById: Map<string, GuestFacts>,
  erasedIds: Set<string>,
  excludeHeldBack: boolean,
  refOf: RefOf
): ConflictCluster[] {
  const refSort = (left: string, right: string) => refOf(left).localeCompare(refOf(right));
  const eligibleGroups: DirectGroup[] = [];
  const adjacency = new Map<string, Set<string>>();
  const groupIndicesByMember = new Map<string, number[]>();

  const addGroup = (group: string[], signal: StrongBaseSignal) => {
    const eligible = [...new Set(group)].filter((id) => {
      const fact = factsById.get(id);
      if (!fact || erasedIds.has(id)) return false;
      return !(excludeHeldBack && heldBack(fact));
    });
    if (eligible.length < 2) return;
    const groupIndex = eligibleGroups.length;
    eligibleGroups.push({ members: eligible, signal });
    for (const id of eligible) {
      if (!adjacency.has(id)) adjacency.set(id, new Set());
      const indices = groupIndicesByMember.get(id);
      if (indices) indices.push(groupIndex);
      else groupIndicesByMember.set(id, [groupIndex]);
    }
    const anchor = eligible[0]!;
    for (const id of eligible.slice(1)) {
      adjacency.get(anchor)!.add(id);
      adjacency.get(id)!.add(anchor);
    }
  };

  for (const group of sharedPhoneGroups) addGroup(group, "shared_phone");
  for (const group of sharedEmailGroups) addGroup(group, "shared_email");

  const visited = new Set<string>();
  const clusters: ConflictCluster[] = [];
  for (const start of [...adjacency.keys()].sort(refSort)) {
    if (visited.has(start)) continue;
    const queue = [start];
    const component: string[] = [];
    const clusterGroupIndices = new Set<number>();
    visited.add(start);
    while (queue.length > 0) {
      const current = queue.shift()!;
      component.push(current);
      for (const g of groupIndicesByMember.get(current) ?? []) clusterGroupIndices.add(g);
      for (const next of adjacency.get(current) ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
      }
    }
    component.sort(refSort);
    const clusterGroups = [...clusterGroupIndices].map((g) => eligibleGroups[g]!);

    const firstNames = new Map<string, number>();
    for (const id of component) {
      const first = firstNameOf(factsById.get(id)?.name)?.toLowerCase();
      if (first) firstNames.set(first, (firstNames.get(first) ?? 0) + 1);
    }

    const perMember = new Map<string, ConflictSignal[]>();
    const allStrong = new Set<ConflictSignal>();
    const allWeak = new Set<ConflictSignal>();
    const strongFor = new Map<string, Set<StrongBaseSignal>>();
    for (const group of clusterGroups) {
      allStrong.add(group.signal);
      for (const id of group.members) {
        let set = strongFor.get(id);
        if (!set) {
          set = new Set();
          strongFor.set(id, set);
        }
        set.add(group.signal);
      }
    }
    for (const id of component) {
      const combined = new Set<ConflictSignal>(strongFor.get(id) ?? []);
      const first = firstNameOf(factsById.get(id)?.name)?.toLowerCase();
      if (first && (firstNames.get(first) ?? 0) > 1) {
        combined.add("same_first_name");
        allWeak.add("same_first_name");
      }
      perMember.set(id, sortSignals(combined));
    }

    clusters.push({
      strength: "strong",
      memberIds: component,
      strongSignals: STRONG_ORDER.filter((signal) => allStrong.has(signal)),
      weakSignals: allWeak.has("same_first_name") ? ["same_first_name"] : [],
      transitive: isTransitiveComponent(component, clusterGroups),
      groups: clusterGroups,
      memberSignals: perMember
    });
  }
  return clusters;
}

function buildWeakNameClusters(
  guests: GuestFacts[],
  erasedIds: Set<string>,
  strongClusters: ConflictCluster[],
  refOf: RefOf,
  excludeHeldBack: boolean
): ConflictCluster[] {
  const refSort = (left: string, right: string) => refOf(left).localeCompare(refOf(right));
  const byFirstName = new Map<string, string[]>();
  for (const guest of guests) {
    if (erasedIds.has(guest.memberId)) continue;
    if (excludeHeldBack && heldBack(guest)) continue;
    const first = firstNameOf(guest.name)?.toLowerCase();
    if (!first) continue;
    const list = byFirstName.get(first);
    if (list) list.push(guest.memberId);
    else byFirstName.set(first, [guest.memberId]);
  }
  const strongSets = strongClusters.map((cluster) => new Set(cluster.memberIds));
  const weakClusters: ConflictCluster[] = [];
  for (const members of byFirstName.values()) {
    const unique = [...new Set(members)].sort(refSort);
    if (unique.length < 2) continue;
    // Skip redundant weak cluster when every member is already in the same strong cluster.
    if (strongSets.some((strong) => unique.every((id) => strong.has(id)))) continue;
    weakClusters.push({
      strength: "weak",
      memberIds: unique,
      strongSignals: [],
      weakSignals: ["same_first_name"],
      transitive: false,
      groups: [],
      memberSignals: new Map(unique.map((id) => [id, ["same_first_name"]]))
    });
  }
  return weakClusters;
}

function compareClusters(left: ConflictCluster, right: ConflictCluster, refOf: RefOf): number {
  if (left.strength !== right.strength) return left.strength === "strong" ? -1 : 1;
  const rank = (cluster: ConflictCluster) =>
    (cluster.strongSignals.includes("shared_email") ? 4 : 0)
    + (cluster.strongSignals.includes("shared_phone") ? 2 : 0)
    + (cluster.weakSignals.includes("same_first_name") ? 1 : 0);
  const diff = rank(right) - rank(left);
  if (diff !== 0) return diff;
  if (right.memberIds.length !== left.memberIds.length) return right.memberIds.length - left.memberIds.length;
  return refOf(left.memberIds[0]!).localeCompare(refOf(right.memberIds[0]!));
}

function orderMembersForDisplay(cluster: ConflictCluster, matchedIds: Set<string> | undefined, refOf: RefOf): string[] {
  const refSort = (left: string, right: string) => refOf(left).localeCompare(refOf(right));
  if (!matchedIds || matchedIds.size === 0) return cluster.memberIds;

  const matched = new Set<string>();
  const neighbors = new Set<string>();
  for (const id of cluster.memberIds) {
    if (matchedIds.has(id)) matched.add(id);
  }
  if (matched.size === 0) return cluster.memberIds;

  for (const group of cluster.groups) {
    if (group.members.some((id) => matched.has(id))) {
      for (const id of group.members) {
        if (!matched.has(id)) neighbors.add(id);
      }
    }
  }
  const rest = cluster.memberIds.filter((id) => !matched.has(id) && !neighbors.has(id));
  return [
    ...[...matched].sort(refSort),
    ...[...neighbors].sort(refSort),
    ...rest
  ];
}

/** Builds direct links strictly for the displayed subset (max 25 members). */
function formatVisibleDirectLinks(
  cluster: ConflictCluster,
  shownMembers: string[],
  refOf: RefOf,
  matchedIds?: Set<string>
): string | undefined {
  if (!cluster.transitive || cluster.groups.length === 0) return undefined;
  const shownSet = new Set(shownMembers);
  const refSort = (left: string, right: string) => refOf(left).localeCompare(refOf(right));
  const pairSignals = new Map<string, { a: string; b: string; signals: Set<StrongBaseSignal> }>();

  for (const group of cluster.groups) {
    const inside = group.members.filter((id) => shownSet.has(id)).sort(refSort);
    if (inside.length < 2) continue;
    for (let i = 0; i < inside.length; i++) {
      const a = inside[i]!;
      for (let j = i + 1; j < inside.length; j++) {
        const b = inside[j]!;
        const key = `${a}\0${b}`;
        let edge = pairSignals.get(key);
        if (!edge) {
          edge = { a, b, signals: new Set() };
          pairSignals.set(key, edge);
        }
        edge.signals.add(group.signal);
      }
    }
  }

  const touchesMatched = (edge: { a: string; b: string }) =>
    matchedIds && (matchedIds.has(edge.a) || matchedIds.has(edge.b)) ? 0 : 1;
  const edges = [...pairSignals.values()]
    .sort((left, right) => touchesMatched(left) - touchesMatched(right) || refSort(left.a, right.a) || refSort(left.b, right.b));
  if (edges.length === 0) return undefined;

  const shownEdges = edges.slice(0, MAX_EDGES_SHOWN);
  const edgeText = shownEdges
    .map(({ a, b, signals }) => `${refOf(a)} ↔ ${refOf(b)} (${sortSignals(signals).join(", ")})`)
    .join("; ");
  const omittedVisible = edges.length - shownEdges.length;
  const hasOmittedMembers = shownMembers.length < cluster.memberIds.length;
  const suffix = omittedVisible > 0
    ? hasOmittedMembers
      ? `; and ${omittedVisible} more direct link(s) between shown profiles, plus direct link(s) involving omitted profiles`
      : `; and ${omittedVisible} more direct link(s)`
    : hasOmittedMembers
      ? "; plus direct link(s) involving omitted profiles"
      : "";
  return `Direct links: ${edgeText}${suffix}`;
}

function formatProfileLine(
  guest: GuestFacts,
  opts: {
    refOf: RefOf;
    erased: boolean;
    hideRelay: boolean;
    applePrivateRelay: boolean;
    unusedRewards: number;
    signals?: ConflictSignal[];
  }
): string {
  const relayValue = opts.erased
    ? "false"
    : opts.hideRelay
      ? "not shown"
      : String(opts.applePrivateRelay);
  const parts = [
    `${displayName(guest, opts.erased)} (reference ${opts.refOf(guest.memberId)})`,
    `status: ${inert(guest.status)}`,
    `joined: ${dateOf(guest.joinedAt)}`,
    `Visits: ${guest.visits.length}`,
    `last visit: ${guest.lastVisitAt ? dateOf(guest.lastVisitAt) : "none"}`,
    `balance: ${amountOf(guest.balance.available, guest.balance.unit)}`,
    `Unused rewards: ${opts.unusedRewards}`,
    `Marketing messages: ${marketingAnswer(guest)}`,
    `apple_private_relay: ${relayValue}`
  ];
  if (opts.signals && opts.signals.length > 0) parts.push(`match signals: ${opts.signals.join(", ")}`);
  return `- ${parts.join(" | ")}`;
}

function formatClusterHeader(cluster: ConflictCluster, index: number): string {
  if (cluster.strength === "weak") {
    return `Cluster ${index + 1} (weak: ${cluster.weakSignals.join(", ")}; common first names collide and are not confirmed duplicates)`;
  }
  const parts = [`strong: ${cluster.strongSignals.join(", ")}`];
  if (cluster.weakSignals.length > 0) parts.push(`weak: ${cluster.weakSignals.join(", ")}`);
  if (cluster.transitive) parts.push("linked indirectly across records");
  return `Cluster ${index + 1} (${parts.join("; ")})`;
}

function formatClusters(
  clusters: ConflictCluster[],
  data: {
    factsById: Map<string, GuestFacts>;
    erasedIds: Set<string>;
    relayIds: Set<string>;
    unusedById: Map<string, number>;
    shareContactDetails: boolean;
    refOf: RefOf;
  },
  matchedIds?: Set<string>
): string[] {
  const blocks: string[] = [];
  let remainingProfiles = MAX_PROFILES_TOTAL;
  let renderedClusters = 0;

  for (const cluster of clusters) {
    if (renderedClusters >= CLUSTERS_SHOWN || remainingProfiles <= 0) break;
    const ordered = orderMembersForDisplay(cluster, matchedIds, data.refOf);
    const take = Math.min(MAX_MEMBERS_PER_CLUSTER, remainingProfiles, ordered.length);
    const shownMembers = ordered.slice(0, take);
    remainingProfiles -= take;

    const lines = [formatClusterHeader(cluster, renderedClusters)];
    const directLinks = formatVisibleDirectLinks(cluster, shownMembers, data.refOf, matchedIds);
    if (directLinks) lines.push(directLinks);
    for (const id of shownMembers) {
      const guest = data.factsById.get(id)!;
      lines.push(formatProfileLine(guest, {
        refOf: data.refOf,
        erased: data.erasedIds.has(id),
        hideRelay: data.shareContactDetails && heldBack(guest),
        applePrivateRelay: data.relayIds.has(id),
        unusedRewards: data.unusedById.get(id) ?? 0,
        signals: cluster.memberSignals.get(id) ?? []
      }));
    }
    if (take < ordered.length) {
      lines.push(`... and ${ordered.length - take} more profile(s) in this cluster omitted.`);
    }
    blocks.push(lines.join("\n"));
    renderedClusters++;
  }

  const omittedClusters = clusters.length - renderedClusters;
  if (omittedClusters > 0) {
    blocks.push(`and ${omittedClusters} more candidate cluster(s) omitted (output capped at ${CLUSTERS_SHOWN} clusters / ${MAX_PROFILES_TOTAL} profiles).`);
  }
  return blocks;
}

function isWholeEmailQuery(wanted: string): boolean {
  const found = addressesIn(wanted);
  return found.length === 1 && found[0] === wanted;
}

// normalizedPhone already fails closed if unexpected tokens remain outside tel: and trailing extensions.
const isWholePhoneQuery = (wanted: string): string => normalizedPhone(wanted);

function matchGuests(
  summary: GuestSummary,
  query: string,
  erasedIds: Set<string>,
  options: ConflictToolOptions,
  refOf: RefOf
): { found: GuestFacts[]; byReference: boolean; byContactQuery: boolean; firstNameCaution: boolean } {
  const wanted = plainText(query).toLowerCase();
  if (!wanted) return { found: [], byReference: false, byContactQuery: false, firstNameCaution: false };
  const refSort = (left: string, right: string) => refOf(left).localeCompare(refOf(right));
  const byReference = isGuestRef(wanted);
  if (byReference) {
    return {
      found: summary.guests
        .filter((guest) => refOf(guest.memberId) === wanted)
        .sort((a, b) => refSort(a.memberId, b.memberId)),
      byReference: true,
      byContactQuery: false,
      firstNameCaution: false
    };
  }
  const firstName = firstNameOf(wanted) ?? "";
  const liveGuests = summary.guests.filter((guest) => !erasedIds.has(guest.memberId));
  const nameIn = (guest: GuestFacts) => firstNameOf(guest.name)?.toLowerCase() ?? "";
  const partial = firstName === "" ? [] : liveGuests.filter((guest) => nameIn(guest).includes(firstName));
  const exact = partial.filter((guest) => nameIn(guest) === firstName);
  const named = new Set(exact.length > 0 ? exact : partial);

  const wholeEmail = isWholeEmailQuery(wanted);
  const wholePhone = isWholePhoneQuery(wanted);
  const byContact = (guest: GuestFacts) =>
    options.shareContactDetails
    && !heldBack(guest)
    && (
      (wholeEmail && wanted === plainText(guest.email).toLowerCase())
      || (wholePhone !== "" && wholePhone === normalizedPhone(guest.phone))
    );

  const found: GuestFacts[] = [];
  let byContactQuery = false;
  for (const guest of liveGuests) {
    const matchedContact = byContact(guest);
    if (matchedContact) byContactQuery = true;
    if (named.has(guest) || matchedContact) found.push(guest);
  }
  found.sort((a, b) => refSort(a.memberId, b.memberId));
  return { found, byReference: false, byContactQuery, firstNameCaution: named.size > 0 && /[\s,]/.test(wanted) };
}

export function checkAccountConflicts(
  snapshot: GuestSnapshot,
  summary: GuestSummary,
  options: ConflictToolOptions,
  query?: string
): string {
  const refOf = makeRefCache(options.refs);
  const signals = snapshot.identity_signals ?? identitySignals(snapshot);
  const erasedIds = new Set(snapshot.members.filter(isErasedMember).map(({ member }) => member.member_id));
  const relayIds = new Set(signals.apple_private_relay.filter((id) => !erasedIds.has(id)));
  const factsById = new Map(summary.guests.map((guest) => [guest.memberId, guest]));
  const unusedById = unusedRewardsByMember(snapshot);

  const heading = `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, read-only duplicate account check.\n`;
  const renderData = {
    factsById,
    erasedIds,
    relayIds,
    unusedById,
    shareContactDetails: options.shareContactDetails,
    refOf
  };
  const notesFooter = [
    ...(options.shareContactDetails ? [CONTACT_SHARING_OMISSION_NOTE] : []),
    NO_MERGE_WARNING
  ];
  const footer = [
    "Email addresses, phone numbers, and internal IDs are not shown here. Use lip_guest or Admin to inspect permitted details.",
    OPT_OUT_NOTE,
    ...notesFooter
  ];

  const clustersFor = (excludeHeldBackWeak: boolean) => {
    // When contact sharing is on, held-back guests are always excluded from strong email/phone checks.
    const strong = buildStrongClusters(
      signals.shared_phone_groups,
      signals.shared_email_groups,
      factsById,
      erasedIds,
      options.shareContactDetails,
      refOf
    );
    const weak = buildWeakNameClusters(summary.guests, erasedIds, strong, refOf, excludeHeldBackWeak);
    return {
      strong,
      weak,
      all: [...strong, ...weak].sort((left, right) => compareClusters(left, right, refOf))
    };
  };

  const activeQuery = query !== undefined && plainText(query) !== "" ? query : undefined;
  if (activeQuery !== undefined) {
    const { found, byReference, byContactQuery, firstNameCaution } = matchGuests(summary, activeQuery, erasedIds, options, refOf);
    if (byReference && found.length === 0) {
      return [
        heading,
        "That guest reference is not from this session. References are made new each time the assistant connects. Call lip_check_account_conflicts without a guest, or look the guest up by first name.",
        "",
        ...notesFooter
      ].join("\n");
    }
    if (found.length === 0) {
      return [
        heading,
        "No guest matches that reference or first name.",
        "",
        ...notesFooter
      ].join("\n");
    }
    const { all } = clustersFor(byContactQuery);
    const matchedIds = new Set(found.map((guest) => guest.memberId));
    const relevant = all.filter((cluster) => cluster.memberIds.some((id) => matchedIds.has(id)));
    const notes: string[] = [];
    if (firstNameCaution) notes.push("Matched by first name only. The last name was not checked, so make sure this is the right guest.");
    if (found.length > 1) notes.push(`Matched ${found.length} guests by that query. Showing candidate conflicts involving those profiles.`);

    if (relevant.length === 0) {
      const shownFound = found.slice(0, MAX_MEMBERS_PER_CLUSTER);
      return [
        heading,
        ...notes,
        "No conflicting profiles found for:",
        ...shownFound.map((guest) => formatProfileLine(guest, {
          refOf,
          erased: erasedIds.has(guest.memberId),
          hideRelay: options.shareContactDetails && heldBack(guest),
          applePrivateRelay: relayIds.has(guest.memberId),
          unusedRewards: unusedById.get(guest.memberId) ?? 0
        })),
        ...(shownFound.length < found.length ? [`... and ${found.length - shownFound.length} more matching profile(s) omitted.`] : []),
        "",
        ...notesFooter
      ].join("\n");
    }

    return [
      heading,
      ...notes,
      ...formatClusters(relevant, renderData, matchedIds),
      "",
      ...footer
    ].join("\n");
  }

  const { strong, weak, all } = clustersFor(false);
  if (all.length === 0) {
    return [
      heading,
      "No candidate duplicate account clusters found (checked shared phone, shared email, and same first name).",
      "",
      ...notesFooter
    ].join("\n");
  }

  return [
    heading,
    `Found ${strong.length} strong-signal cluster(s) and ${weak.length} weak-signal cluster(s).`,
    ...formatClusters(all, renderData),
    "",
    ...footer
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
      description: `Read-only lookup for candidate duplicate accounts or identity conflicts (shared phone, shared email, or same first name as a weak signal). Flags Apple Private Relay addresses as a boolean only and never exposes raw email addresses, phone numbers, or internal IDs. When contact sharing is on, guests who have not agreed to marketing are omitted from email/phone conflict checks. Never merges or modifies accounts; a human must verify ownership before changing anything. ${WHERE_RESULTS_GO}`,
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
