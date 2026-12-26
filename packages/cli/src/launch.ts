import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";

const PORT_ATTEMPTS = 10;

/** Opens a URL in the default browser. Failure only means the user clicks the link. */
export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): void {
  const [command, args] = platform === "darwin"
    ? ["open", [url]] as const
    : platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]] as const
      : ["xdg-open", [url]] as const;
  const child = spawn(command, [...args], { detached: true, stdio: "ignore" });
  child.once("error", () => undefined);
  child.unref();
}

const markerPath = (databasePath: string): string => `${databasePath}.server.json`;

/** Remembers which server owns a database, so a second start can reopen it. */
export function recordServer(databasePath: string, port: number): () => void {
  const path = markerPath(databasePath);
  writeFileSync(path, JSON.stringify({ port, pid: process.pid }), { mode: 0o600 });
  return () => rmSync(path, { force: true });
}

/**
 * Returns the URL of a live server that already uses this database. The marker
 * supplies only a port, so an edited file can never send the browser elsewhere.
 */
export async function serverForDatabase(databasePath: string, host: string): Promise<string | undefined> {
  try {
    const { port, pid } = JSON.parse(readFileSync(markerPath(databasePath), "utf8")) as Record<string, unknown>;
    if (!isWholeNumber(port, 65_535) || !isWholeNumber(pid, Number.MAX_SAFE_INTEGER)) return undefined;
    process.kill(pid, 0);
    const url = `http://${host}:${port}`;
    return await answersAsLip(url) ? url : undefined;
  } catch {
    // No marker, or the server behind it has stopped.
    return undefined;
  }
}

function isWholeNumber(value: unknown, maximum: number): value is number {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= maximum;
}

async function answersAsLip(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/.well-known/lip`, { signal: AbortSignal.timeout(1_000) });
    const body = await response.json() as { protocol?: unknown };
    return response.ok && body.protocol === "LIP";
  } catch {
    return false;
  }
}

function portIsFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

export async function nextFreePort(host: string, preferred: number): Promise<number> {
  for (let port = preferred; port < preferred + PORT_ATTEMPTS && port <= 65_535; port += 1) {
    if (await portIsFree(host, port)) return port;
  }
  throw new Error(`Ports ${preferred}-${preferred + PORT_ATTEMPTS - 1} are in use. Choose another with --port`);
}
