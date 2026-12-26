import { mkdtempSync, rmSync } from "node:fs";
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
      const url = `http://127.0.0.1:${await listen({ protocol: "LIP" })}`;
      const forget = recordServer(mine, url);
      expect(await serverForDatabase(mine)).toBe(url);
      expect(await serverForDatabase(join(directory, "another-clone.db"))).toBeUndefined();
      forget();
      expect(await serverForDatabase(mine)).toBeUndefined();

      recordServer(mine, `http://127.0.0.1:${await listen({ hello: "world" })}`);
      expect(await serverForDatabase(mine)).toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("moves past a busy port", async () => {
    const busy = await listen({});
    expect(await nextFreePort("127.0.0.1", busy)).toBeGreaterThan(busy);
  });
});
