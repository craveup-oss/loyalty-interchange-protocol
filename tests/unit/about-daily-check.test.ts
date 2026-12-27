import { describe, expect, it, vi } from "vitest";
import { SecretBox, SettingsService, dailyUpdateCheck, type AboutSettings } from "@loyalty-interchange/server";
import { about, release } from "./about-fixtures.js";
import { MASTER, MemoryStore } from "./settings-fixtures.js";

describe("automatic update check", () => {
  const DAY_ONE = "2026-12-26T10:53:00.000Z";
  const DAY_TWO = "2026-12-27T11:00:00.000Z";
  const DAY_THREE = "2026-12-28T11:00:00.000Z";

  async function daily(tag = "v0.3.2", store = new MemoryStore()) {
    const clock = { now: new Date(DAY_ONE) };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => release(tag));
    const { settings } = await about({ fetchImpl, now: () => clock.now }, store);
    const use = (): Promise<boolean> => dailyUpdateCheck(settings, () => clock.now);
    return { clock, fetchImpl, settings, store, use };
  }

  it("never asks GitHub before someone who can change settings has opened Settings", async () => {
    const { clock, fetchImpl, settings, use } = await daily();

    for (const at of [DAY_ONE, DAY_TWO, DAY_THREE]) {
      clock.now = new Date(at);
      await settings.view();
      expect(await use()).toBe(false);
    }

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("waits a full day after Settings was first opened, then asks once a day", async () => {
    const { clock, fetchImpl, settings, use } = await daily();

    await settings.run("about", "opened", {}, "owner-1");
    await Promise.all([use(), use(), use()]);
    clock.now = new Date("2026-12-27T10:52:00.000Z");
    expect(await use()).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(settings.read<AboutSettings>("about")).toEqual({ check_daily: true, settings_opened_at: DAY_ONE });

    clock.now = new Date(DAY_TWO);
    expect(await Promise.all([use(), use(), use()])).toEqual([true, true, true]);
    clock.now = new Date("2026-12-27T23:59:00.000Z");
    expect(await use()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://api.github.com/repos/craveup-oss/openregulars/releases/latest");
    expect(fetchImpl.mock.calls[0]![1]?.headers).toEqual({ accept: "application/vnd.github+json", "user-agent": "openregulars-update-check" });
    expect(fetchImpl.mock.calls[0]![1]?.body).toBeUndefined();
    expect((await settings.sectionView("about")).info?.["update"]).toMatchObject({ checked_at: DAY_TWO, latest_version: "0.3.2" });

    clock.now = new Date(DAY_THREE);
    expect(await use()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("remembers the first opening only", async () => {
    const { clock, settings } = await daily();

    await settings.run("about", "opened", {}, "owner-1");
    clock.now = new Date(DAY_TWO);
    await settings.run("about", "opened", {}, "owner-2");

    expect(settings.read<AboutSettings>("about").settings_opened_at).toBe(DAY_ONE);
  });

  it("counts a failed check as that day's one attempt and keeps the last good answer", async () => {
    const { clock, fetchImpl, settings, use } = await daily();
    await settings.run("about", "opened", {}, "owner-1");
    await settings.run("about", "check-updates", {}, "owner-1");
    fetchImpl.mockClear();

    clock.now = new Date(DAY_TWO);
    fetchImpl.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await use()).toBe(false);
    expect(await use()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await settings.sectionView("about")).info?.["update"]).toMatchObject({ checked_at: DAY_ONE });

    clock.now = new Date(DAY_THREE);
    expect(await use()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("asks nothing while the daily switch is off", async () => {
    const { clock, fetchImpl, settings, use } = await daily();
    await settings.run("about", "opened", {}, "owner-1");
    await settings.update("about", { values: { check_daily: false } });

    clock.now = new Date(DAY_TWO);
    expect(await use()).toBe(false);
    await expect(settings.run("about", "daily-check", {}, "owner-1")).resolves.toMatchObject({ result: { checked: false } });
    expect(fetchImpl).not.toHaveBeenCalled();

    await settings.update("about", { values: { check_daily: true } });
    expect(await use()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not check again on a day the owner already pressed the button", async () => {
    const { clock, fetchImpl, settings, use } = await daily();
    await settings.run("about", "opened", {}, "owner-1");

    clock.now = new Date(DAY_TWO);
    await settings.run("about", "check-updates", {}, "owner-1");
    expect(await use()).toBe(false);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("asks once when two servers share the database", async () => {
    const store = new MemoryStore();
    const here = await daily("v0.3.2", store);
    await here.settings.run("about", "opened", {}, "owner-1");
    const there = await daily("v0.3.2", store);

    here.clock.now = new Date(DAY_TWO);
    there.clock.now = new Date(DAY_TWO);
    const asked = await Promise.all([here.use(), there.use()]);

    expect(asked.filter(Boolean)).toHaveLength(1);
    expect(here.fetchImpl.mock.calls.length + there.fetchImpl.mock.calls.length).toBe(1);
  });

  it("keeps a switch the owner flipped while GitHub was answering", async () => {
    const { clock, fetchImpl, settings, use } = await daily();
    await settings.run("about", "opened", {}, "owner-1");
    clock.now = new Date(DAY_TWO);
    let answer: (response: Response) => void = () => undefined;
    fetchImpl.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));

    const checking = use();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await settings.update("about", { values: { check_daily: false } });
    answer(release("v0.4.0"));
    await checking;

    expect(settings.read<AboutSettings>("about")).toMatchObject({
      check_daily: false,
      update_check: { latest_version: "0.4.0" }
    });
  });

  it("asks once however the clock steps back and forth across midnight", async () => {
    const { clock, fetchImpl, settings, use } = await daily();
    await settings.run("about", "opened", {}, "owner-1");

    const asked: boolean[] = [];
    for (let step = 0; step < 6; step += 1) {
      clock.now = new Date(step % 2 === 0 ? "2026-12-29T00:00:01.000Z" : "2026-12-28T23:59:59.000Z");
      asked.push(await use());
    }

    expect(asked).toEqual([true, false, false, false, false, false]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("leaves 20 hours after the last attempt, even when a new day has begun", async () => {
    const { clock, fetchImpl, settings, use } = await daily();
    await settings.run("about", "opened", {}, "owner-1");
    clock.now = new Date("2026-12-27T23:00:00.000Z");
    fetchImpl.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await use()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    clock.now = new Date("2026-12-28T18:59:00.000Z");
    expect(await use()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    clock.now = new Date("2026-12-28T19:00:00.000Z");
    expect(await use()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("waits for the clock while the stored last attempt is in the future", async () => {
    const { clock, fetchImpl, settings, use } = await daily();
    await settings.run("about", "opened", {}, "owner-1");
    clock.now = new Date("2027-01-10T12:00:00.000Z");
    expect(await use()).toBe(true);

    for (const at of ["2026-12-28T12:00:00.000Z", "2026-12-30T12:00:00.000Z", "2027-01-10T11:59:59.000Z"]) {
      clock.now = new Date(at);
      expect(await use()).toBe(false);
      await expect(settings.run("about", "daily-check", {}, "server")).resolves.toMatchObject({ result: { checked: false } });
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    clock.now = new Date("2027-01-11T12:00:00.000Z");
    expect(await use()).toBe(true);
  });

  it("does nothing on a server whose settings have no About", async () => {
    const settings = await SettingsService.create({
      store: new MemoryStore(),
      secrets: new SecretBox({ source: { kind: "memory", key: MASTER }, scope: "test" }),
      sections: []
    });

    expect(await dailyUpdateCheck(settings)).toBe(false);
  });
});
