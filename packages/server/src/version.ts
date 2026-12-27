import { readFileSync } from "node:fs";

let cached: string | undefined;

/**
 * The OpenRegulars version, read from this package's manifest. The release
 * tooling keeps every published package on the root version, so this needs no
 * second copy to keep in step.
 */
export function productVersion(): string {
  if (cached) return cached;
  try {
    const manifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8")
    ) as { version?: unknown };
    cached = typeof manifest.version === "string" && manifest.version ? manifest.version : "unknown";
  } catch {
    cached = "unknown";
  }
  return cached;
}
