import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AiUsageStore, summarizeAiUsage, type AiUsageRequest, type AiUsageState } from "@loyalty-interchange/server";
import { StateRevisionConflictError, type AsyncStateStore, type VersionedState } from "@loyalty-interchange/storage";
import { AsyncSqliteStateStore } from "@loyalty-interchange/storage-sqlite";

const DECEMBER = "2026-12-01T00:00:00.000Z";
const asked = (at: string, task: AiUsageRequest["task"] = "guest_draft"): AiUsageRequest =>
  ({ at, task, provider: "mistral", model: "example-model" });
const answered = { inputTokens: 120, outputTokens: 40, durationMs: 900, ok: true } as const;

describe("the AI usage count a server keeps", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const database = (): string => {
    const directory = mkdtempSync(join(tmpdir(), "lip-ai-usage-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    return join(directory, "reference.db");
  };
  const open = (path: string): AiUsageStore => {
    const usage = new AiUsageStore({ store: new AsyncSqliteStateStore<AiUsageState>({ path, key: "program:ai-usage" }) });
    cleanups.push(() => usage.close());
    return usage;
  };

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it("writes down a request before it is sent and its outcome afterwards", async () => {
    const usage = open(database());

    const reservation = await usage.reserve(asked("2026-12-27T10:00:00.000Z"), undefined);
    expect(await usage.entries()).toEqual([{ id: reservation, ...asked("2026-12-27T10:00:00.000Z") }]);
    await usage.settle(reservation!, answered);

    expect(await usage.entries()).toEqual([{ id: reservation, ...asked("2026-12-27T10:00:00.000Z"), ...answered }]);
    expect(summarizeAiUsage(await usage.entries())).toMatchObject([{ period: "2026-12", task: "guest_draft", requests: 1, unsettled: 0, inputTokens: 120 }]);
  });

  it("gives back a reservation for a request that was never sent", async () => {
    const usage = open(database());
    const kept = await usage.reserve(asked("2026-12-27T10:00:00.000Z"), undefined);
    const returned = await usage.reserve(asked("2026-12-27T10:01:00.000Z"), undefined);

    await usage.settle(returned!, "not_sent");
    await usage.settle("no-such-reservation", "not_sent");
    await usage.settle("no-such-reservation", answered);

    expect((await usage.entries()).map(({ id }) => id)).toEqual([kept]);
  });

  it("stops at the monthly limit, counting unsettled requests and only this month's", async () => {
    const usage = open(database());
    const cap = { since: DECEMBER, limit: 2 };
    await usage.reserve(asked("2026-11-30T23:59:59.000Z"), cap);
    await usage.reserve(asked("2026-12-02T09:00:00.000Z"), cap);
    const second = await usage.reserve(asked("2026-12-03T09:00:00.000Z", "connection_test"), cap);

    expect(second).toBeTypeOf("string");
    expect(await usage.reserve(asked("2026-12-04T09:00:00.000Z"), cap)).toBeUndefined();
    expect(await usage.reserve(asked("2026-12-04T09:00:00.000Z"), { since: DECEMBER, limit: 0 })).toBeUndefined();
    expect(await usage.entries()).toHaveLength(3);

    await usage.settle(second!, "not_sent");
    expect(await usage.reserve(asked("2026-12-05T09:00:00.000Z"), cap)).toBeTypeOf("string");
  });

  it("never lets requests made at the same moment on two servers pass the limit together", async () => {
    const path = database();
    const [here, there] = [open(path), open(path)];
    const cap = { since: DECEMBER, limit: 5 };

    const reservations = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      (index % 2 === 0 ? here : there).reserve(asked(`2026-12-10T09:00:${String(index).padStart(2, "0")}.000Z`), cap)));

    expect(reservations.filter((id) => id !== undefined)).toHaveLength(5);
    expect(new Set(reservations.filter((id) => id !== undefined)).size).toBe(5);
    expect(await there.entries()).toHaveLength(5);
  });

  it("forgets requests older than a year, so the record cannot grow without end", async () => {
    const usage = open(database());
    await usage.reserve(asked("2025-11-30T23:00:00.000Z"), undefined);
    await usage.reserve(asked("2025-12-01T00:00:00.000Z"), undefined);

    await usage.reserve(asked("2026-12-27T10:00:00.000Z"), undefined);

    expect((await usage.entries()).map(({ at }) => at)).toEqual(["2025-12-01T00:00:00.000Z", "2026-12-27T10:00:00.000Z"]);
  });

  it("is not emptied, or its limit reopened, by a request dated in the future", async () => {
    const path = database();
    const usage = new AiUsageStore({
      store: new AsyncSqliteStateStore<AiUsageState>({ path, key: "program:ai-usage" }),
      now: () => new Date("2026-12-27T10:00:00.000Z")
    });
    cleanups.push(() => usage.close());
    const cap = { since: DECEMBER, limit: 2 };
    await usage.reserve(asked("2026-01-15T09:00:00.000Z"), undefined);
    await usage.reserve(asked("2026-12-02T09:00:00.000Z"), cap);
    await usage.reserve(asked("2026-12-03T09:00:00.000Z"), cap);

    await usage.reserve(asked("2031-06-01T00:00:00.000Z"), undefined);

    expect((await usage.entries()).map(({ at }) => at.slice(0, 7))).toEqual(["2026-01", "2026-12", "2026-12", "2031-06"]);
    expect(await usage.reserve(asked("2026-12-27T10:00:00.000Z"), cap)).toBeUndefined();
    expect(await usage.reserve(asked("2026-12-27T10:00:00.000Z"), { since: "2027-01-01T00:00:00.000Z", limit: 5 })).toBeTypeOf("string");
  });

  it("starts empty after a reset and holds nothing but counts", async () => {
    const path = database();
    const usage = open(path);
    const reservation = await usage.reserve(asked("2026-12-27T10:00:00.000Z"), undefined);
    await usage.settle(reservation!, answered);
    const raw = new AsyncSqliteStateStore<AiUsageState>({ path, key: "program:ai-usage" });
    cleanups.push(() => raw.close());

    expect(Object.keys((await raw.load())!.state.entries[0]!).sort())
      .toEqual(["at", "durationMs", "id", "inputTokens", "model", "ok", "outputTokens", "provider", "task"]);
    expect((await raw.load())!.state.version).toBe(1);

    await usage.clear();
    expect(await usage.entries()).toEqual([]);
  });

  it("fails loudly, without guessing, when the record cannot be read or keeps being overtaken", async () => {
    class Stubborn implements AsyncStateStore<AiUsageState> {
      public constructor(private readonly found: VersionedState<AiUsageState> | null, private readonly failure?: Error) {}
      public async load(): Promise<VersionedState<AiUsageState> | null> { return this.found; }
      public async save(): Promise<number> { throw this.failure ?? new StateRevisionConflictError(1, 2); }
      public async clear(): Promise<void> {}
      public async close(): Promise<void> {}
    }
    const future = { state: { version: 2, entries: [] } as unknown as AiUsageState, revision: 1 };

    await expect(new AiUsageStore({ store: new Stubborn(future) }).reserve(asked(DECEMBER), undefined))
      .rejects.toThrowError("The AI usage record was written by a newer version of OpenRegulars");
    await expect(new AiUsageStore({ store: new Stubborn(future) }).entries()).rejects.toThrowError("newer version");
    await expect(new AiUsageStore({ store: new Stubborn(null) }).reserve(asked(DECEMBER), undefined))
      .rejects.toThrowError("The AI usage record is too busy to change");
    await expect(new AiUsageStore({ store: new Stubborn(null, new Error("disk full")) }).reserve(asked(DECEMBER), undefined))
      .rejects.toThrowError("disk full");
  });
});
