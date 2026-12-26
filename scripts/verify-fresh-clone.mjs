/**
 * Follows the README from a clean clone of HEAD: install, start, open.
 *
 * Other CI jobs build before they run, which hid a first-run crash caused by
 * missing workspace builds. This check starts exactly where a newcomer does.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const START_TIMEOUT_MS = 90_000;
const root = resolve(import.meta.dirname, "..");
const directory = mkdtempSync(join(tmpdir(), "lip-fresh-clone-"));
const clone = join(directory, "repo");
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: "inherit" });

let server;
let output = "";
let exited = false;

function stop() {
  if (!server?.pid || exited) return Promise.resolve();
  return new Promise((done) => {
    server.once("close", done);
    process.kill(-server.pid, "SIGTERM");
  });
}

try {
  run("git", ["clone", "--quiet", "--no-local", root, clone], directory);
  run("npm", ["install", "--no-audit", "--no-fund"], clone);
  server = spawn("npm", ["start", "--", "--no-open", "--port", "43210"], {
    cwd: clone,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  server.once("close", () => { exited = true; });
  for (const stream of [server.stdout, server.stderr]) {
    stream.on("data", (chunk) => { output += chunk; });
  }

  const deadline = Date.now() + START_TIMEOUT_MS;
  let base;
  while (!base) {
    if (exited) throw new Error("npm start exited before the server was ready");
    if (Date.now() > deadline) throw new Error("npm start was not ready in time");
    base = output.match(/Admin\s+(http:\/\/[^/\s]+)\/admin\//)?.[1];
    if (!base) await new Promise((next) => setTimeout(next, 250));
  }
  const admin = await fetch(`${base}/admin/`);
  if (!admin.ok) throw new Error(`Admin returned HTTP ${admin.status}`);
  const snapshot = await fetch(`${base}/admin/api/v1/snapshot`, {
    headers: { authorization: "Bearer lip-dev-key" }
  });
  const { workspace } = await snapshot.json();
  if (!workspace?.needs_setup) throw new Error("A new workspace did not offer the setup guide");
  console.log(`[pass] A fresh clone installs, starts, and offers setup at ${base}/admin/`);
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
}
