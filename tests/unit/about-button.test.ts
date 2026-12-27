import { describe, expect, it, vi } from "vitest";
import type { AboutSettings } from "@loyalty-interchange/server";
import { about, press, release } from "./about-fixtures.js";
import { MemoryStore } from "./settings-fixtures.js";

const START = "2026-12-26T10:53:00.000Z";
const FAILED = { status: 502, code: "update_check_failed" };

/** About with a clock the test moves and a GitHub that answers `tag`. */
async function button(tag = "v0.3.2", store = new MemoryStore()) {
  const clock = { now: new Date(START) };
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => release(tag));
  const { settings } = await about({ fetchImpl, now: () => clock.now }, store);
  const later = (seconds: number): void => { clock.now = new Date(clock.now.getTime() + seconds * 1_000); };
  return { clock, fetchImpl, later, settings, store };
}

describe("the Check for updates button", () => {
  it("asks GitHub once when pressed, and sends nothing about this install", async () => {
    const { fetchImpl, settings, store } = await button();

    await settings.view();
    expect(fetchImpl).not.toHaveBeenCalled();

    const outcome = await press(settings);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.github.com/repos/craveup-oss/openregulars/releases/latest");
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toEqual({ accept: "application/vnd.github+json", "user-agent": "openregulars-update-check" });
    expect(outcome.result).toEqual({ checked: true });
    expect(outcome.section.status).toEqual({ tone: "on", main: "OpenRegulars 0.3.2", quiet: "Up to date when last checked" });
    const found = {
      checked_at: START,
      latest_version: "0.3.2",
      release_url: "https://github.com/craveup-oss/openregulars/releases/tag/v0.3.2"
    };
    expect(outcome.section.info?.["update"]).toEqual({ ...found, newer: false });
    expect(store.current!.state.sections["about"]!.values).toEqual({
      check_daily: true,
      last_attempt_at: START,
      update_check: found
    });
  });

  it("keeps the last good answer when a check fails", async () => {
    const { fetchImpl, later, settings } = await button();
    await press(settings);

    const failures: Array<() => Promise<Response>> = [
      async () => { throw new TypeError("fetch failed"); },
      async () => new Response("rate limited", { status: 403 }),
      async () => new Response("not json", { status: 200 }),
      async () => new Response(JSON.stringify({ tag_name: "nightly" }), { status: 200 }),
      async () => new Response(JSON.stringify(["v9.9.9"]), { status: 200 })
    ];
    for (const failure of failures) {
      later(61);
      fetchImpl.mockImplementationOnce(failure);
      await expect(press(settings)).rejects.toMatchObject(FAILED);
    }

    expect(fetchImpl).toHaveBeenCalledTimes(1 + failures.length);
    expect((await settings.sectionView("about")).info?.["update"]).toMatchObject({ checked_at: START, latest_version: "0.3.2" });
  });

  it("does not ask GitHub again within a minute of a good answer", async () => {
    const { fetchImpl, later, settings } = await button();

    await press(settings);
    later(30);
    expect((await press(settings)).result).toEqual({ checked: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    later(31);
    expect((await press(settings)).result).toEqual({ checked: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("makes one request for presses that overlap", async () => {
    const { fetchImpl, settings } = await button("v0.4.0");
    let answer: (response: Response) => void = () => undefined;
    fetchImpl.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));

    const presses = Array.from({ length: 20 }, () => press(settings));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    answer(release("v0.4.0"));
    const outcomes = await Promise.all(presses);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(outcomes.map(({ result }) => result)).toEqual(Array.from({ length: 20 }, () => ({ checked: true })));
    expect(outcomes.at(-1)!.section.info?.["update"]).toMatchObject({ latest_version: "0.4.0", newer: true });
  });

  it("does not ask again within a minute of a failed attempt, and says to wait", async () => {
    const { fetchImpl, later, settings } = await button();
    fetchImpl.mockImplementation(async () => { throw new TypeError("fetch failed"); });

    await expect(press(settings)).rejects.toMatchObject(FAILED);
    later(1);
    const again = await Promise.allSettled(Array.from({ length: 50 }, () => press(settings)));

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    for (const outcome of again) {
      expect(outcome).toMatchObject({
        status: "rejected",
        reason: { ...FAILED, message: "OpenRegulars asked GitHub a moment ago and has no answer. Wait a minute, then try again." }
      });
    }

    later(60);
    await expect(press(settings)).rejects.toMatchObject(FAILED);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("holds the minute across servers that share the database", async () => {
    const here = await button();
    const there = await button("v0.3.2", here.store);

    await press(here.settings);
    there.later(10);
    expect((await press(there.settings)).result).toEqual({ checked: false });

    expect(there.fetchImpl).not.toHaveBeenCalled();
    expect((await there.settings.sectionView("about")).info?.["update"]).toMatchObject({ checked_at: START });
  });

  it("still works after the server's clock has been set back", async () => {
    const { clock, fetchImpl, settings } = await button();
    await press(settings);

    clock.now = new Date("2026-12-20T08:00:00.000Z");
    expect((await press(settings)).result).toEqual({ checked: true });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(settings.read<AboutSettings>("about").last_attempt_at).toBe("2026-12-20T08:00:00.000Z");
  });
});
