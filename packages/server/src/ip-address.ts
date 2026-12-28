import { isIP } from "node:net";

/** The eight groups of an IPv6 address as numbers, however it is spelled. Comparing text would miss "fd20:00ce:0::254". */
export function groupsOf(address: string): number[] | undefined {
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
export function embeddedIpv4(groups: readonly number[]): string | undefined {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const ipv4 = (high: number, low: number): string => [high >> 8, high & 255, low >> 8, low & 255].join(".");
  if (g0 === 0x2002) return ipv4(g1, g2);
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return ipv4(g6, g7);
  if (g2 !== 0 || g3 !== 0 || g4 !== 0) return undefined;
  if (g0 === 0x64 && g1 === 0xff9b && g5 === 0) return ipv4(g6, g7);
  const unspecifiedOrLoopback = g5 === 0 && g6 === 0 && g7 <= 1;
  return g0 === 0 && g1 === 0 && (g5 === 0xffff || g5 === 0) && !unspecifiedOrLoopback ? ipv4(g6, g7) : undefined;
}
