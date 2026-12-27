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
/** Cloud metadata services outside the link-local range. */
const METADATA_ADDRESSES = new Set(["100.100.100.200", "fd00:ec2::254"]);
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

/** An IPv4 address written inside IPv6, in either the dotted or the hex form. */
function mappedIpv4(address: string): string | undefined {
  if (!address.startsWith("::ffff:")) return undefined;
  const rest = address.slice("::ffff:".length);
  if (isIP(rest) === 4) return rest;
  const parts = rest.split(":").map((part) => Number.parseInt(part, 16));
  const [high, low] = parts;
  if (parts.length !== 2 || high === undefined || low === undefined || Number.isNaN(high) || Number.isNaN(low)) return undefined;
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

function privateIpv6(address: string): boolean {
  if (address === "::1") return true;
  const mapped = mappedIpv4(address);
  if (mapped !== undefined) return privateIpv4(mapped);
  const first = Number.parseInt(address.split(":", 1)[0] ?? "", 16);
  return (first >= 0xfc00 && first <= 0xfdff) || (first >= 0xfe80 && first <= 0xfebf);
}

/**
 * Link-local and cloud-metadata addresses hold machine credentials, not models. They are
 * refused for every provider, whatever the server operator allows.
 */
export function isNeverAllowedAiAddress(address: string): boolean {
  const host = bareHost(address);
  const family = isIP(host);
  if (family === 4) return host.startsWith("169.254.") || METADATA_ADDRESSES.has(host);
  if (family !== 6) return false;
  const mapped = mappedIpv4(host);
  if (mapped !== undefined) return isNeverAllowedAiAddress(mapped);
  const first = Number.parseInt(host.split(":", 1)[0] ?? "", 16);
  return (first >= 0xfe80 && first <= 0xfebf) || METADATA_ADDRESSES.has(host);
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
 * Whether requests plainly stay on the owner's own machine or network. Used for what the
 * owner is told and for how long to wait, never for what is allowed.
 */
export function aiStaysOnOwnNetwork(settings: AiAddressSettings): boolean {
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
    // A name that reads as the owner's own network earned plain HTTP and the words "stays on
    // your own network", so it must not lead anywhere else.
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
  return [...checked];
}

/** A key belongs to one provider at one host. Phase 2 stores this next to the key. */
export function aiKeyScope(settings: AiAddressSettings): string {
  return `${settings.provider}|${addressUrl(settings).origin}`;
}

/**
 * Provider and full address, for telling two configurations apart. An address can carry a
 * password or a key, so only its SHA-256 is ever returned.
 */
export function aiAddressFingerprint(settings: AiAddressSettings): string {
  let address: string;
  try {
    address = addressUrl(settings).href.replace(/\/+$/, "");
  } catch {
    address = `?${settings.address?.trim() ?? ""}`;
  }
  return createHash("sha256").update(JSON.stringify([settings.provider, address])).digest("hex");
}

/** True when a saved key must be thrown away because it was entered for somewhere else. */
export function aiSettingsChangeClearsKey(previous: AiAddressSettings, next: AiAddressSettings): boolean {
  try {
    return aiKeyScope(previous) !== aiKeyScope(next);
  } catch {
    return true;
  }
}
