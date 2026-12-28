import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
  assertSafeOutboundDestination,
  assertSafeOutboundUrl,
  resolveHostAddresses,
  type OutboundAddressResolver
} from "../outbound-url.js";
import { AiError } from "./errors.js";
import { AI_PROVIDER_TRAITS } from "./traits.js";
import type { AiAddressSettings, AiProviderKind } from "./types.js";

const OWN_NETWORK_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".lan", ".home.arpa"];
/** Cloud metadata services outside the link-local range. The IPv6 ones are written out in full, for comparing group by group. */
const METADATA_IPV4 = "100.100.100.200";
const METADATA_IPV6 = new Set(["fd00:ec2:0:0:0:0:0:254", "fd20:ce:0:0:0:0:0:254"]);
const METADATA_NAMES = ["metadata", "instance-data"];

export interface AiNetworkPolicy {
  /**
   * Set by whoever runs the server, never by the owner in Settings. Off by default, which
   * switches the local model and LM Studio off and keeps an OpenAI-compatible service on the
   * public internet. On lets those three use loopback and private addresses. Link-local and
   * cloud-metadata addresses are refused either way.
   */
  allowPrivateNetworks?: boolean | undefined;
  resolver?: OutboundAddressResolver | undefined;
}

function bareHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function privateIpv4(address: string): boolean {
  const [a = -1, b = -1] = address.split(".").map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** The eight groups of an IPv6 address as numbers, however it is spelled. Comparing text would miss "fd20:00ce:0::254". */
function groupsOf(address: string): number[] | undefined {
  if (isIP(address) !== 6) return undefined;
  const text = address.split("%", 1)[0] ?? "";
  const tailStart = text.lastIndexOf(":") + 1;
  const dotted = text.slice(tailStart).split(".").map(Number);
  const [a = 0, b = 0, c = 0, d = 0] = dotted;
  const hex = dotted.length === 4 ? `${text.slice(0, tailStart)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}` : text;
  const [head = "", tail] = hex.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const gap = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(gap).fill("0"), ...right].map((group) => Number.parseInt(group, 16));
}

/** The IPv4 address carried inside an IPv6 one: IPv4-mapped, IPv4-translated (::ffff:0:0:0/96), IPv4-compatible, NAT64 (64:ff9b::/96) or 6to4 (2002::/16). */
function embeddedIpv4(groups: readonly number[]): string | undefined {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const ipv4 = (high: number, low: number): string => [high >> 8, high & 255, low >> 8, low & 255].join(".");
  if (g0 === 0x2002) return ipv4(g1, g2);
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return ipv4(g6, g7);
  if (g2 !== 0 || g3 !== 0 || g4 !== 0) return undefined;
  if (g0 === 0x64 && g1 === 0xff9b && g5 === 0) return ipv4(g6, g7);
  const unspecifiedOrLoopback = g5 === 0 && g6 === 0 && g7 <= 1;
  return g0 === 0 && g1 === 0 && (g5 === 0xffff || g5 === 0) && !unspecifiedOrLoopback ? ipv4(g6, g7) : undefined;
}

function privateIpv6(address: string): boolean {
  const groups = groupsOf(address) ?? [];
  const inside = embeddedIpv4(groups);
  if (inside !== undefined) return privateIpv4(inside);
  const first = groups[0] ?? 0;
  return groups.join(":") === "0:0:0:0:0:0:0:1" || (first >= 0xfc00 && first <= 0xfdff) || (first >= 0xfe80 && first <= 0xfebf);
}

/**
 * Link-local and cloud-metadata addresses hold machine credentials, not models. They are
 * refused for every provider, whatever the server operator allows, in every spelling and
 * when carried inside another address.
 */
export function isNeverAllowedAiAddress(address: string): boolean {
  const host = bareHost(address);
  if (isIP(host) === 4) return host.startsWith("169.254.") || host === METADATA_IPV4;
  const groups = groupsOf(host);
  if (groups === undefined) return false;
  const inside = embeddedIpv4(groups);
  if (inside !== undefined) return isNeverAllowedAiAddress(inside);
  const [first = 0, second = 0, third = 0] = groups;
  // 64:ff9b:1::/48 is NAT64 for local use: where it leads is up to the network, so all of it is refused.
  if (first === 0x64 && second === 0xff9b && third === 1) return true;
  return (first >= 0xfe80 && first <= 0xfebf) || METADATA_IPV6.has(groups.map((group) => group.toString(16)).join(":"));
}

function isMetadataName(hostname: string): boolean {
  const host = bareHost(hostname);
  return METADATA_NAMES.some((name) => host === name || host.startsWith(`${name}.`));
}

/**
 * Whether a host is plainly on the owner's own machine or network, judged from the name
 * alone. A public-looking name is never treated as local, whatever it resolves to, so the
 * owner is told its name.
 */
export function isOwnNetworkHost(hostname: string): boolean {
  const host = bareHost(hostname);
  const family = isIP(host);
  if (family === 4) return privateIpv4(host);
  if (family === 6) return privateIpv6(host);
  if (host === "") return false;
  return !host.includes(".") || OWN_NETWORK_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * The address as the owner gave it, checked for shape only: a fixed provider's own address,
 * otherwise HTTPS, or plain HTTP for a host that is plainly on the owner's own network.
 * Whether this server may go there at all is a separate question; see aiBaseAddress.
 */
function addressUrl({ provider, address }: AiAddressSettings): URL {
  const traits = AI_PROVIDER_TRAITS[provider];
  if (traits.fixedAddress !== undefined) return new URL(traits.fixedAddress);
  const given = address?.trim() || traits.defaultAddress || "";
  if (given === "") throw new AiError("no_address");
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    throw new AiError("address_not_allowed");
  }
  const plainHttp = url.protocol === "http:" && isOwnNetworkHost(url.hostname);
  if (
    (url.protocol !== "https:" && !plainHttp) ||
    url.search !== "" ||
    url.hash !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    isMetadataName(url.hostname) ||
    isNeverAllowedAiAddress(url.hostname)
  ) {
    throw new AiError("address_not_allowed");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

/**
 * The address requests start from, or the reason this server may not use it. Anthropic and
 * Mistral have one address each. The local model and LM Studio exist only where the server
 * operator allows private networks. An OpenAI-compatible service must pass the outbound
 * guard (HTTPS, public network) unless the operator allows private networks too.
 */
export function aiBaseAddress(settings: AiAddressSettings, { allowPrivateNetworks = false }: AiNetworkPolicy = {}): URL {
  const traits = AI_PROVIDER_TRAITS[settings.provider];
  if (traits.ownHardware && !allowPrivateNetworks) throw new AiError("local_off");
  const url = addressUrl(settings);
  if (traits.fixedAddress !== undefined || allowPrivateNetworks) return url;
  if (isOwnNetworkHost(url.hostname)) throw new AiError("local_off");
  try {
    assertSafeOutboundUrl(url);
  } catch {
    throw new AiError("address_not_allowed");
  }
  return url;
}

/**
 * Whether the address is plainly on the owner's own machine or network. Used for what the
 * owner is told and for how long to wait, never for what is allowed.
 */
export function aiAddressOnOwnNetwork(settings: AiAddressSettings): boolean {
  if (!AI_PROVIDER_TRAITS[settings.provider].ownNetwork) return false;
  try {
    return isOwnNetworkHost(addressUrl(settings).hostname);
  } catch {
    return false;
  }
}

async function lookUp(resolver: OutboundAddressResolver, hostname: string): Promise<readonly string[]> {
  try {
    return await resolver(hostname);
  } catch {
    throw new AiError("unreachable");
  }
}

/**
 * Run just before each request. Returns the addresses that were checked, and the request
 * must connect to one of those and nothing else: looking the name up a second time would
 * let it answer differently (DNS rebinding).
 */
export async function resolveAiDestination(
  provider: AiProviderKind,
  url: URL,
  { allowPrivateNetworks = false, resolver = resolveHostAddresses }: AiNetworkPolicy = {}
): Promise<string[]> {
  const traits = AI_PROVIDER_TRAITS[provider];
  const host = bareHost(url.hostname);
  if (isMetadataName(host)) throw new AiError("address_not_allowed");
  if (traits.ownNetwork && allowPrivateNetworks) {
    const addresses = isIP(host) > 0 ? [host] : await lookUp(resolver, host);
    if (addresses.length === 0 || addresses.some(isNeverAllowedAiAddress)) throw new AiError("address_not_allowed");
    // A name that reads as the owner's own network earned plain HTTP, so it must not lead anywhere else.
    if (isOwnNetworkHost(host) && !addresses.every(isOwnNetworkHost)) throw new AiError("address_not_allowed");
    return [...addresses];
  }
  if (traits.ownHardware) throw new AiError("local_off");
  let checked: readonly string[] = isIP(host) > 0 ? [host] : [];
  try {
    await assertSafeOutboundDestination(url, {
      resolver: async (hostname) => {
        checked = await lookUp(resolver, hostname);
        return checked;
      }
    });
  } catch (error) {
    throw error instanceof AiError ? error : new AiError("address_not_allowed");
  }
  // The shared guard does not look inside NAT64 or 6to4 addresses, so the answer is checked here as well.
  if (checked.some((address) => isNeverAllowedAiAddress(address) || isOwnNetworkHost(address))) throw new AiError("address_not_allowed");
  return [...checked];
}

const wholeAddress = (settings: AiAddressSettings): string => addressUrl(settings).href.replace(/\/+$/, "");
const hashed = (provider: string, address: string): string => createHash("sha256").update(JSON.stringify([provider, address])).digest("hex");

/**
 * A key belongs to one provider at one whole address: another path on the same server is
 * somewhere else, a trailing slash is not. An address can carry a password or a key, so
 * only a SHA-256 is returned. Throws when the address cannot be read.
 */
export function aiKeyScope(settings: AiAddressSettings): string {
  return hashed(settings.provider, wholeAddress(settings));
}

/** The same for telling two configurations apart, and never throwing: an unreadable address is its own text. */
export function aiAddressFingerprint(settings: AiAddressSettings): string {
  try {
    return aiKeyScope(settings);
  } catch {
    return hashed(settings.provider, `?${settings.address?.trim() ?? ""}`);
  }
}

/** True when a saved key must be thrown away because it was entered for somewhere else. */
export function aiSettingsChangeClearsKey(previous: AiAddressSettings, next: AiAddressSettings): boolean {
  try {
    return aiKeyScope(previous) !== aiKeyScope(next);
  } catch {
    return true;
  }
}
