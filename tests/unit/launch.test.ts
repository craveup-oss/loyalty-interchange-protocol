import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { nextFreePort, runningServerUrl } from "../../packages/cli/src/launch.js";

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
  it("recognizes a LIP server but not another app on the same port", async () => {
    const lip = await listen({ protocol: "LIP" });
    const other = await listen({ hello: "world" });
    expect(await runningServerUrl("127.0.0.1", lip)).toBe(`http://127.0.0.1:${lip}`);
    expect(await runningServerUrl("127.0.0.1", other)).toBeUndefined();
  });

  it("moves past a busy port", async () => {
    const busy = await listen({});
    expect(await nextFreePort("127.0.0.1", busy)).toBeGreaterThan(busy);
  });
});
