import { connect } from "node:net";
import { describe, expect, it } from "vitest";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import { startReferenceServer, type StructuredRequestLog } from "@loyalty-interchange/server";
import { makeProgram } from "../fixtures.js";

/** fetch() normalizes the request target, so these are written to the socket as they are. */
function send(url: string, target: string): Promise<string> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    let answer = "";
    const socket = connect(Number(port), hostname, () =>
      socket.write(`GET ${target} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`)
    );
    socket.setTimeout(3_000, () => socket.destroy(new Error(`No answer for ${target}`)));
    socket.on("data", (chunk) => { answer += chunk.toString(); });
    socket.on("end", () => resolve(answer));
    socket.on("error", reject);
  });
}

describe("request target", () => {
  it.each(["//", "///", "//:80", "http://", "http://[", "//[::1"])("answers 400 for %s and keeps serving", async (target) => {
    const logged: StructuredRequestLog[] = [];
    const running = await startReferenceServer(new LoyaltyEngine(makeProgram()), {
      apiKey: "request-target-key",
      requestLogger: (entry) => logged.push(entry)
    });
    try {
      const answer = await send(running.url, target);
      expect(answer).toMatch(/^HTTP\/1\.1 400 /);
      expect(answer).toContain("application/problem+json");
      expect(answer).toContain("\"code\":\"invalid_request_target\"");
      expect(logged).toMatchObject([{ status: 400 }]);
      expect((await fetch(`${running.url}/health`)).status).toBe(200);
    } finally {
      await running.close();
    }
  });
});
