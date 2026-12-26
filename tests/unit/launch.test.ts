import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { nextFreePort, recordServer, serverForDatabase } from "../../packages/cli/src/launch.js";

const servers: Server[] = [];
async function listen(body: unknown): Promise<number> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) =>
    new Promise((resolve) => server.close(resolve))));
});

describe("quickstart launch", () => {
  it("reopens only the server that uses the same database", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lip-launch-"));
    try {
      const mine = join(directory, "mine.db");
      const port = await listen({ protocol: "LIP" });
      const find = (path: string) => serverForDatabase(path, "127.0.0.1");
      const forget = recordServer(mine, port);
      expect(await find(mine)).toBe(`http://127.0.0.1:${port}`);
      expect(await find(join(directory, "another-clone.db"))).toBeUndefined();
      forget();
      expect(await find(mine)).toBeUndefined();

      recordServer(mine, await listen({ hello: "world" }));
      expect(await find(mine)).toBeUndefined();

      for (const marker of [
        { url: "http://attacker.example", pid: process.pid },
        { port: `${port}@attacker.example`, pid: process.pid },
        { port, pid: 0 }
      ]) {
        writeFileSync(`${mine}.server.json`, JSON.stringify(marker));
        expect(await find(mine)).toBeUndefined();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("moves past a busy port", async () => {
    const busy = await listen({});
    expect(await nextFreePort("127.0.0.1", busy)).toBeGreaterThan(busy);
  });
});
