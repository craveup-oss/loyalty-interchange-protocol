import { spawn } from "node:child_process";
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

/** Returns the URL when a LIP server already answers on this address. */
export async function runningServerUrl(host: string, port: number): Promise<string | undefined> {
  const url = `http://${host}:${port}`;
  try {
    const response = await fetch(`${url}/.well-known/lip`, { signal: AbortSignal.timeout(1_000) });
    const body = await response.json() as { protocol?: unknown };
    return response.ok && body.protocol === "LIP" ? url : undefined;
  } catch {
    return undefined;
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
