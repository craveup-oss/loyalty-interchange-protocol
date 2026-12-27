import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isNewerVersion, latestRelease, resolveUpdateCheck } from "@loyalty-interchange/server";

const AT = new Date("2026-12-26T10:53:00.000Z");
const FAILED = { status: 502, code: "update_check_failed" };

/** An answer whose body sends `chunk` whenever it is asked for more, for ever. */
function endless(chunk: Uint8Array | undefined, seen = { bytes: 0, cancelled: false }) {
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!chunk) return new Promise<void>(() => undefined);
      seen.bytes += chunk.byteLength;
      controller.enqueue(chunk);
      return undefined;
    },
    cancel() {
      seen.cancelled = true;
    }
  }, { highWaterMark: 0 });
  return { response: new Response(body, { status: 200 }), seen };
}

const answering = (body: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;

describe("version comparison", () => {
  it("knows a newer release from an older or equal one", () => {
    expect(isNewerVersion("0.4.0", "0.3.2")).toBe(true);
    expect(isNewerVersion("0.3.10", "0.3.9")).toBe(true);
    expect(isNewerVersion("1.0.0", "0.9.9")).toBe(true);
    expect(isNewerVersion("0.3.2", "0.3.2")).toBe(false);
    expect(isNewerVersion("0.3.1", "0.3.2")).toBe(false);
    expect(isNewerVersion("0.2.9", "0.3.0")).toBe(false);
  });

  it("treats a release as newer than its own pre-release", () => {
    expect(isNewerVersion("0.4.0", "0.4.0-beta.1")).toBe(true);
    expect(isNewerVersion("0.4.0", "0.4.1-beta.1")).toBe(false);
  });

  it("does not guess when a version cannot be read", () => {
    expect(isNewerVersion("0.4.0", "unknown")).toBeUndefined();
    expect(isNewerVersion("nightly", "0.3.2")).toBeUndefined();
  });
});

describe("the LIP_UPDATE_CHECK switch", () => {
  it("reads true or false, and unset as on", () => {
    expect(resolveUpdateCheck({})).toBe(true);
    expect(resolveUpdateCheck({ LIP_UPDATE_CHECK: "  " })).toBe(true);
    expect(resolveUpdateCheck({ LIP_UPDATE_CHECK: "true" })).toBe(true);
    expect(resolveUpdateCheck({ LIP_UPDATE_CHECK: " false " })).toBe(false);
  });

  it("refuses a value that is neither true nor false", () => {
    for (const value of ["0", "off", "no", "FALSE", "disabled"]) {
      expect(() => resolveUpdateCheck({ LIP_UPDATE_CHECK: value }))
        .toThrowError(`LIP_UPDATE_CHECK must be true or false, not "${value}"`);
    }
  });
});

describe("asking GitHub for the latest release", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives up five seconds after asking when the answer's body never ends", async () => {
    vi.useFakeTimers();
    const { response, seen } = endless(undefined);
    const outcome = latestRelease((async () => response) as typeof fetch, AT).then(() => "answered", (error: unknown) => error);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(await Promise.race([outcome, "still waiting"])).toBe("still waiting");
    await vi.advanceTimersByTimeAsync(1);

    expect(await Promise.race([outcome, "still waiting"])).toMatchObject(FAILED);
    expect(seen.cancelled).toBe(true);
  });

  it("gives up five seconds after asking when GitHub never answers at all", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const silent = ((_url: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    }) as typeof fetch;
    const outcome = latestRelease(silent, AT).then(() => "answered", (error: unknown) => error);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(await Promise.race([outcome, "still waiting"])).toMatchObject(FAILED);
    expect(signal?.aborted).toBe(true);
  });

  it("stops reading an answer that is far longer than a release", async () => {
    const { response, seen } = endless(new Uint8Array(16 * 1024).fill(0x20));

    await expect(latestRelease((async () => response) as typeof fetch, AT)).rejects.toMatchObject(FAILED);

    expect(seen.bytes).toBeLessThanOrEqual(96 * 1024);
    expect(seen.cancelled).toBe(true);
  });

  it("reads an answer the size GitHub really sends", async () => {
    const found = await latestRelease(answering({ tag_name: "v0.4.0", body: "x".repeat(40 * 1024) }), AT);

    expect(found).toEqual({
      checked_at: "2026-12-26T10:53:00.000Z",
      latest_version: "0.4.0",
      release_url: "https://github.com/craveup-oss/openregulars/releases/tag/v0.4.0"
    });
  });

  it("accepts only a short, plain version number as the latest release", async () => {
    for (const tag of ["v1.2.3", "1.2.3", "99999.99999.99999"]) {
      expect((await latestRelease(answering({ tag_name: tag }), AT)).latest_version).toBe(tag.replace(/^v/, ""));
    }
    const refused = [`v${"9".repeat(200_000)}.0.0`, "100000.0.0", "1.2", "v1.2.3-beta.1", "v1.2.3\n", " 1.2.3", "1.2.3/../..", 123, null];
    for (const tag of refused) {
      await expect(latestRelease(answering({ tag_name: tag }), AT)).rejects.toMatchObject(FAILED);
    }
  });

  it("sends the headers the telemetry page lists and nothing else", async () => {
    const received: IncomingHttpHeaders[] = [];
    const server = createServer((request, response) => {
      received.push(request.headers);
      response.end(JSON.stringify({ tag_name: "v0.3.2" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    try {
      await latestRelease(((_url: unknown, init?: RequestInit) => fetch(address, init)) as typeof fetch, AT);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    expect(Object.keys(received[0]!).sort()).toEqual([
      "accept",
      "accept-encoding",
      "accept-language",
      "connection",
      "host",
      "sec-fetch-mode",
      "user-agent"
    ]);
    expect(received[0]).toMatchObject({
      accept: "application/vnd.github+json",
      "accept-language": "*",
      "sec-fetch-mode": "cors",
      "user-agent": "openregulars-update-check"
    });
  });
});
