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
const OPT_OUT_NOTE =
  "Note: Marketing opt-out propagation is one hop (direct shared email or phone); in an indirectly linked cluster, accounts can show both \"yes\" and \"no\".";
const CLUSTERS_SHOWN = 25;
const MAX_MEMBERS_PER_CLUSTER = 25;
const MAX_PROFILES_TOTAL = 100;
const MAX_EDGES_SHOWN = 25;

export type ConflictSignal = "shared_phone" | "shared_email" | "shared_contact_detail" | "same_first_name";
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

interface DirectEdge {
  a: string;
  b: string;
  signals: ConflictSignal[];
}

interface ConflictCluster {
  strength: "strong" | "weak";
  memberIds: string[];
  strongSignals: ConflictSignal[];
  weakSignals: ConflictSignal[];
  transitive: boolean;
  edges: DirectEdge[];
  memberSignals: Map<string, ConflictSignal[]>;
}

const STRONG_ORDER: ConflictSignal[] = ["shared_email", "shared_phone", "shared_contact_detail"];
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

function byRef(refs: GuestRefs) {
  return (left: string, right: string) => refs.refFor(left).localeCompare(refs.refFor(right));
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

function directEdgesFor(
  component: string[],
  groups: DirectGroup[],
  factsById: Map<string, GuestFacts>,
  maskHeldBackEdges: boolean,
  refs: GuestRefs
): { edges: DirectEdge[]; transitive: boolean; memberStrongSignals: Map<string, Set<ConflictSignal>> } {
  const refSort = byRef(refs);
  const memberSet = new Set(component);
  const neighbors = new Map<string, Set<string>>();
  const pairSignals = new Map<string, { a: string; b: string; signals: Set<ConflictSignal> }>();
  const memberStrongSignals = new Map<string, Set<ConflictSignal>>();
  const ensure = <K, V>(map: Map<K, Set<V>>, key: K) => {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    return set;
  };

  let singleGroupCoversAll = false;
  for (const group of groups) {
    const inside = group.members.filter((id) => memberSet.has(id));
    if (inside.length < 2) continue;
    if (inside.length === component.length) singleGroupCoversAll = true;
    const sorted = [...inside].sort(refSort);
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i]!;
      const aHeld = heldBack(factsById.get(a)!);
      for (let j = i + 1; j < sorted.length; j++) {
        const b = sorted[j]!;
        const bHeld = heldBack(factsById.get(b)!);
        ensure(neighbors, a).add(b);
        ensure(neighbors, b).add(a);
        const effective: ConflictSignal = maskHeldBackEdges && (aHeld || bHeld)
          ? "shared_contact_detail"
          : group.signal;
        ensure(memberStrongSignals, a).add(effective);
        ensure(memberStrongSignals, b).add(effective);
        const edgeKey = `${a}\0${b}`;
        let edge = pairSignals.get(edgeKey);
        if (!edge) {
          edge = { a, b, signals: new Set() };
          pairSignals.set(edgeKey, edge);
        }
        edge.signals.add(effective);
      }
    }
  }

  const transitive = component.length > 2 && !singleGroupCoversAll
    && component.some((id) => (neighbors.get(id)?.size ?? 0) < component.length - 1);

  const edges: DirectEdge[] = [...pairSignals.values()]
    .map(({ a, b, signals }) => ({ a, b, signals: sortSignals(signals) }))
    .sort((left, right) => refSort(left.a, right.a) || refSort(left.b, right.b));

  return { edges, transitive, memberStrongSignals };
}

function buildStrongClusters(
  sharedPhoneGroups: string[][],
  sharedEmailGroups: string[][],
  factsById: Map<string, GuestFacts>,
  erasedIds: Set<string>,
  options: ConflictToolOptions,
  excludeHeldBack: boolean
): ConflictCluster[] {
  const refSort = byRef(options.refs);
  const eligibleGroups: DirectGroup[] = [];
  const adjacency = new Map<string, Set<string>>();

  const addGroup = (group: string[], signal: StrongBaseSignal) => {
    const eligible = [...new Set(group)].filter((id) => {
      const fact = factsById.get(id);
      if (!fact || erasedIds.has(id)) return false;
      return !(excludeHeldBack && heldBack(fact));
    });
    if (eligible.length < 2) return;
    eligibleGroups.push({ members: eligible, signal });
    for (const id of eligible) {
      if (!adjacency.has(id)) adjacency.set(id, new Set());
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
    component.sort(refSort);
    const hasShareable = component.some((id) => !heldBack(factsById.get(id)!));
    const hasHeldBack = component.some((id) => heldBack(factsById.get(id)!));
    const maskHeldBackEdges = options.shareContactDetails && hasShareable && hasHeldBack;

    const { edges, transitive, memberStrongSignals } = directEdgesFor(
      component,
      eligibleGroups,
      factsById,
      maskHeldBackEdges,
      options.refs
    );

    const firstNames = new Map<string, number>();
    for (const id of component) {
      const first = firstNameOf(factsById.get(id)?.name)?.toLowerCase();
      if (first) firstNames.set(first, (firstNames.get(first) ?? 0) + 1);
    }

    const perMember = new Map<string, ConflictSignal[]>();
    const allStrong = new Set<ConflictSignal>();
    const allWeak = new Set<ConflictSignal>();
    for (const id of component) {
      const strongForMember = memberStrongSignals.get(id) ?? new Set<ConflictSignal>();
      const combined = new Set<ConflictSignal>(strongForMember);
      for (const signal of strongForMember) allStrong.add(signal);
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
      transitive,
      edges,
      memberSignals: perMember
    });
  }
  return clusters;
}

function buildWeakNameClusters(
  guests: GuestFacts[],
  erasedIds: Set<string>,
  strongClusters: ConflictCluster[],
  refs: GuestRefs,
  excludeHeldBack: boolean
): ConflictCluster[] {
  const refSort = byRef(refs);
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
      edges: [],
      memberSignals: new Map(unique.map((id) => [id, ["same_first_name"]]))
    });
  }
  return weakClusters;
}

function compareClusters(left: ConflictCluster, right: ConflictCluster, refs: GuestRefs): number {
  if (left.strength !== right.strength) return left.strength === "strong" ? -1 : 1;
  const rank = (cluster: ConflictCluster) =>
    (cluster.strongSignals.includes("shared_email") ? 8 : 0)
    + (cluster.strongSignals.includes("shared_phone") ? 4 : 0)
    + (cluster.strongSignals.includes("shared_contact_detail") ? 2 : 0)
    + (cluster.weakSignals.includes("same_first_name") ? 1 : 0);
  const diff = rank(right) - rank(left);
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
    refs: GuestRefs;
  }
): string[] {
  const blocks: string[] = [];
  let remainingProfiles = MAX_PROFILES_TOTAL;
  let renderedClusters = 0;

  for (const cluster of clusters) {
    if (renderedClusters >= CLUSTERS_SHOWN || remainingProfiles <= 0) break;
    const take = Math.min(MAX_MEMBERS_PER_CLUSTER, remainingProfiles, cluster.memberIds.length);
    const shownMembers = cluster.memberIds.slice(0, take);
    remainingProfiles -= take;

    const lines = [formatClusterHeader(cluster, renderedClusters)];
    if (cluster.transitive && cluster.edges.length > 0) {
      const shownMemberSet = new Set(shownMembers);
      const visibleEdges = cluster.edges.filter((edge) => shownMemberSet.has(edge.a) && shownMemberSet.has(edge.b));
      const shownEdges = visibleEdges.slice(0, MAX_EDGES_SHOWN);
      if (shownEdges.length > 0) {
        const edgeText = shownEdges
          .map((edge) => `${data.refs.refFor(edge.a)} ↔ ${data.refs.refFor(edge.b)} (${edge.signals.join(", ")})`)
          .join("; ");
        const omittedEdges = visibleEdges.length - shownEdges.length;
        lines.push(`Direct links: ${edgeText}${omittedEdges > 0 ? `; and ${omittedEdges} more direct link(s)` : ""}`);
      }
    }
    for (const id of shownMembers) {
      lines.push(formatProfileLine(data.factsById.get(id)!, {
        refs: data.refs,
        erased: data.erasedIds.has(id),
        applePrivateRelay: data.relayIds.has(id),
        unusedRewards: data.unusedById.get(id) ?? 0,
        signals: cluster.memberSignals.get(id) ?? []
      }));
    }
    if (take < cluster.memberIds.length) {
      lines.push(`... and ${cluster.memberIds.length - take} more profile(s) in this cluster omitted.`);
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

function matchGuests(
  summary: GuestSummary,
  query: string,
  erasedIds: Set<string>,
  options: ConflictToolOptions
): { found: GuestFacts[]; byReference: boolean; byContactQuery: boolean; firstNameCaution: boolean } {
  const wanted = plainText(query).toLowerCase();
  if (!wanted) return { found: [], byReference: false, byContactQuery: false, firstNameCaution: false };
  const refSort = byRef(options.refs);
  const byReference = isGuestRef(wanted);
  if (byReference) {
    return {
      found: summary.guests
        .filter((guest) => options.refs.refFor(guest.memberId) === wanted)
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
  const wantedPhone = normalizedPhone(wanted);
  const byContact = (guest: GuestFacts) =>
    options.shareContactDetails
    && !heldBack(guest)
    && (
      wanted === plainText(guest.email).toLowerCase()
      || (wantedPhone !== "" && wantedPhone === normalizedPhone(guest.phone))
    );
  const found = liveGuests
    .filter((guest) => named.has(guest) || byContact(guest))
    .sort((a, b) => refSort(a.memberId, b.memberId));
  const byContactQuery = named.size === 0 && found.length > 0;
  return { found, byReference: false, byContactQuery, firstNameCaution: named.size > 0 && /[\s,]/.test(wanted) };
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

  const heading = `${GUEST_TEXT_NOTICE}\nAs of ${dateOf(summary.at)}, read-only duplicate account check.\n`;
  const renderData = { factsById, erasedIds, relayIds, unusedById, refs: options.refs };
  const footer = [
    "Email addresses, phone numbers, and internal IDs are not shown here. Use lip_guest or Admin to inspect permitted details.",
    OPT_OUT_NOTE,
    NO_MERGE_WARNING
  ];

  const clustersFor = (excludeHeldBack: boolean) => {
    const strong = buildStrongClusters(signals.shared_phone_groups, signals.shared_email_groups, factsById, erasedIds, options, excludeHeldBack);
    const weak = buildWeakNameClusters(summary.guests, erasedIds, strong, options.refs, excludeHeldBack);
    return {
      strong,
      weak,
      all: [...strong, ...weak].sort((left, right) => compareClusters(left, right, options.refs))
    };
  };

  if (query !== undefined) {
    const { found, byReference, byContactQuery, firstNameCaution } = matchGuests(summary, query, erasedIds, options);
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
    // Never return held-back guests when a query matched by email or phone.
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
          refs: options.refs,
          erased: erasedIds.has(guest.memberId),
          applePrivateRelay: relayIds.has(guest.memberId),
          unusedRewards: unusedById.get(guest.memberId) ?? 0
        })),
        ...(shownFound.length < found.length ? [`... and ${found.length - shownFound.length} more matching profile(s) omitted.`] : []),
        "",
        NO_MERGE_WARNING
      ].join("\n");
    }

    return [
      heading,
      ...notes,
      ...formatClusters(relevant, renderData),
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
      NO_MERGE_WARNING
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
