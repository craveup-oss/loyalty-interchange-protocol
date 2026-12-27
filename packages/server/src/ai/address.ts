import { isIP } from "node:net";
import {
  assertSafeOutboundDestination,
  assertSafeOutboundUrl,
  resolveHostAddresses,
  type OutboundAddressResolver
} from "../outbound-url.js";
import { AiError } from "./errors.js";
import type { AiAddressSettings, AiProviderKind } from "./types.js";

export const AI_ANTHROPIC_ADDRESS = "https://api.anthropic.com";
export const AI_LOCAL_DEFAULT_ADDRESS = "http://localhost:11434";

const OWN_NETWORK_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".lan", ".home.arpa"];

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

function parseAddress(address: string): URL {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    throw new AiError("address_not_allowed");
  }
  if (url.search !== "") throw new AiError("address_not_allowed");
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

function localAddress(address: string): URL {
  const url = parseAddress(address);
  const plainHttp = url.protocol === "http:" && isOwnNetworkHost(url.hostname);
  if (url.username || url.password || url.hash || (url.protocol !== "https:" && !plainHttp)) {
    throw new AiError("address_not_allowed");
  }
  return url;
}

/**
 * The address requests start from. Hosted and OpenAI-compatible services must pass the
 * outbound guard (HTTPS, public network). The local model is the one exception: it may use
 * loopback or a private address, and plain HTTP only there.
 */
export function aiBaseAddress({ provider, address }: AiAddressSettings): URL {
  if (provider === "anthropic") return new URL(AI_ANTHROPIC_ADDRESS);
  const given = address?.trim() ?? "";
  if (provider === "local") return localAddress(given === "" ? AI_LOCAL_DEFAULT_ADDRESS : given);
  if (given === "") throw new AiError("no_address");
  const url = parseAddress(given);
  try {
    assertSafeOutboundUrl(url);
  } catch {
    throw new AiError("address_not_allowed");
  }
  return url;
}

/** Run just before each request: the DNS half of the outbound guard. */
export async function assertAiDestination(
  provider: AiProviderKind,
  url: URL,
  resolver: OutboundAddressResolver = resolveHostAddresses
): Promise<void> {
  if (provider === "local") return;
  let lookupFailed = false;
  const lookup: OutboundAddressResolver = async (hostname) => {
    try {
      return await resolver(hostname);
    } catch (error) {
      lookupFailed = true;
      throw error;
    }
  };
  try {
    await assertSafeOutboundDestination(url, { resolver: lookup });
  } catch {
    // A lookup that itself failed means the name could not be found, not that it is unsafe.
    throw new AiError(lookupFailed ? "unreachable" : "address_not_allowed");
  }
}

/** A key belongs to one provider at one host. Phase 2 stores this next to the key. */
export function aiKeyScope(settings: AiAddressSettings): string {
  return `${settings.provider}|${aiBaseAddress(settings).origin}`;
}

/** True when a saved key must be thrown away because it was entered for somewhere else. */
export function aiSettingsChangeClearsKey(previous: AiAddressSettings, next: AiAddressSettings): boolean {
  try {
    return aiKeyScope(previous) !== aiKeyScope(next);
  } catch {
    return true;
  }
}
