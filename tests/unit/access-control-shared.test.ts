import { afterEach, describe, expect, it, vi } from "vitest";
import { StateRevisionConflictError, type AsyncStateStore, type VersionedState } from "@loyalty-interchange/storage";
import {
  AccessControlService,
  type AccessControlState,
  type TenantApiKey,
  type TenantPrincipal,
  type TenantUser
} from "@loyalty-interchange/server";

/** One database row that several servers open. Like Postgres, it answers later and refuses stale writes. */
class SharedRow {
  public current: VersionedState<AccessControlState> | null = null;
  public saves = 0;
  public loads = 0;
  public failure: Error | undefined;
  public hold: Promise<void> | undefined;
  public holdLoads: Promise<void> | undefined;
  /** Holds back what a save or load that already ran reports. */
  public holdAnswers: Promise<void> | undefined;

  public open(): AsyncStateStore<AccessControlState> {
    const pause = () => new Promise<void>((resolve) => setImmediate(resolve));
    return {
      load: async () => {
        this.loads += 1;
        await pause();
        await this.holdLoads;
        if (this.failure) throw this.failure;
        const read = structuredClone(this.current);
        await this.holdAnswers;
        return read;
      },
      save: async (state, expected) => {
        this.saves += 1;
        const saving = structuredClone(state);
        await pause();
        await this.hold;
        if (this.failure) throw this.failure;
        const actual = this.current?.revision ?? 0;
        if (expected !== undefined && expected !== actual) throw new StateRevisionConflictError(expected, actual);
        this.current = { state: saving, revision: actual + 1 };
        await this.holdAnswers;
        return actual + 1;
      },
      clear: async () => { this.current = null; },
      close: async () => undefined
    };
  }
}

const server = (row: SharedRow) =>
  AccessControlService.create({ store: row.open(), tenantId: "tenant-acme", tenantName: "Acme" });
const keyOn = (service: AccessControlService, name = "POS") =>
  service.createApiKey({ name, role: "integration" }, service.rootPrincipal());
const CLOCKS = ["Date", "performance"] as const;
const later = (ms: number) => vi.advanceTimersByTime(ms);
const gate = () => {
  let open = () => {};
  return { closed: new Promise<void>((resolve) => { open = resolve; }), open: () => open() };
};

const unavailable = { name: "AccessUnavailableError", status: 503 };

afterEach(() => { vi.useRealTimers(); });

describe("access control on a shared database", () => {
  it("accepts a key on every one of many requests at once", async () => {
    const service = await server(new SharedRow());
    const { secret } = await keyOn(service);
    const answers = await Promise.all(Array.from({ length: 20 }, () => service.authenticate(secret)));
    expect(answers.every(Boolean)).toBe(true);
    await service.close();
  });

  it("records when a key was last used without waiting, and at most once a minute", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS] });
    const row = new SharedRow();
    const service = await server(row);
    const { secret } = await keyOn(service);
    const before = row.saves;
    let release = () => {};
    row.hold = new Promise((resolve) => { release = resolve; });
    expect(await service.authenticate(secret)).toBeDefined();
    expect(await service.authenticate(secret)).toBeDefined();
    release();
    await vi.waitFor(() => expect(row.current!.state.api_keys[0]!.last_used_at).toBeDefined());
    expect(row.saves).toBe(before + 1);

    const first = row.current!.state.api_keys[0]!.last_used_at;
    later(61_000);
    await service.authenticate(secret);
    await vi.waitFor(() => expect(row.current!.state.api_keys[0]!.last_used_at).not.toBe(first));
    await service.close();
  });

  it("accepts keys for 30 seconds without the database, then refuses until it can be read", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS] });
    const row = new SharedRow();
    const service = await server(row);
    const { api_key, secret } = await keyOn(service);
    row.failure = new Error("connection lost");
    later(15_000);
    expect(await service.authenticate(secret)).toBeDefined();
    later(14_000);
    expect(await service.principalForApiKey(api_key.key_id)).toBeDefined();
    later(2_000);
    await expect(service.authenticate(secret)).rejects.toMatchObject(unavailable);
    await expect(service.authenticate("not-a-key")).rejects.toMatchObject(unavailable);
    await expect(service.principalForApiKey(api_key.key_id)).rejects.toMatchObject(unavailable);
    row.failure = undefined;
    expect(await service.authenticate(secret)).toBeDefined();
    await service.close();
  });

  it("answers the first request after a long quiet time", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS] });
    const row = new SharedRow();
    const service = await server(row);
    const { secret } = await keyOn(service);
    later(86_400_000);
    expect(await service.authenticate(secret)).toBeDefined();
    await service.close();
  });

  it.each([
    ["is in a format it cannot read", (row: SharedRow) => {
      row.current = { state: { ...row.current!.state, version: 2 as 1 }, revision: row.current!.revision + 1 };
    }],
    ["is gone", (row: SharedRow) => { row.current = null; }]
  ])("refuses keys at once when the stored access list %s", async (_, change) => {
    vi.useFakeTimers({ toFake: [...CLOCKS] });
    const row = new SharedRow();
    const service = await server(row);
    const { secret } = await keyOn(service);
    const saved = row.current;
    change(row);
    later(2_001);
    await expect(service.authenticate(secret)).rejects.toMatchObject(unavailable);
    await expect(service.authenticate(secret)).rejects.toMatchObject(unavailable);
    row.current = saved;
    expect(await service.authenticate(secret)).toBeDefined();
    await service.close();
  });

  it("times out queued changes on one five-second deadline without running expired ones later", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS, "setTimeout", "clearTimeout"] });
    const row = new SharedRow();
    const service = await server(row);
    const { api_key } = await keyOn(service);
    const savesBefore = row.saves;
    const slow = gate();
    row.hold = slow.closed;
    const first = service.recordAudit(service.rootPrincipal(), "test.1", "test");
    const second = service.recordAudit(service.rootPrincipal(), "test.2", "test");
    const third = service.revokeApiKey(api_key.key_id, service.rootPrincipal());
    const expectations = [first, second, third].map((p) =>
      expect(p).rejects.toMatchObject({ status: 503, code: "access_change_unconfirmed" })
    );
    await vi.waitFor(() => expect(row.saves).toBe(savesBefore + 1));
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(expectations);
    row.hold = undefined;
    slow.open();
    await service.close();
    expect(row.current!.state.api_keys[0]).toMatchObject({ active: true });
    expect(row.current!.state.audit.map((entry) => entry.action)).not.toContain("test.2");
    expect(row.saves).toBe(savesBefore + 1);
  });

  it("rejects a queued change if the clock passes its deadline before its outer timer fires", async () => {
    const row = new SharedRow();
    const service = await server(row);
    const { api_key } = await keyOn(service);
    const savesBefore = row.saves;
    const slow = gate();
    row.hold = slow.closed;
    const first = service.recordAudit(service.rootPrincipal(), "test.slow", "test");
    const second = service.revokeApiKey(api_key.key_id, service.rootPrincipal());
    await vi.waitFor(() => expect(row.saves).toBe(savesBefore + 1));
    const nowSpy = vi.spyOn(performance, "now");
    const base = performance.now();
    nowSpy.mockReturnValue(base + 6_000);
    try {
      row.hold = undefined;
      slow.open();
      await expect(second).rejects.toMatchObject({ status: 503, code: "access_change_unconfirmed" });
      await first;
    } finally {
      nowSpy.mockRestore();
    }
    expect(row.current!.state.api_keys[0]).toMatchObject({ active: true });
  });

  it("does not wait for ever on a database that stops answering", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS, "setTimeout", "clearTimeout"] });
    const row = new SharedRow();
    const service = await server(row);
    const { api_key } = await keyOn(service);
    row.holdLoads = new Promise(() => {});
    later(3_000);
    const during = service.principalForApiKey(api_key.key_id);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await during).toBeDefined();
    later(30_000);
    const after = service.principalForApiKey(api_key.key_id);
    const refused = expect(after).rejects.toMatchObject(unavailable);
    await vi.advanceTimersByTimeAsync(5_000);
    await refused;
    row.holdLoads = undefined;
    expect(await service.principalForApiKey(api_key.key_id)).toBeDefined();
  });

  it("lets a key be revoked after an earlier save never finished", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS, "setTimeout", "clearTimeout"] });
    const row = new SharedRow();
    const service = await server(row);
    const { api_key, secret } = await keyOn(service);
    const saves = row.saves;
    row.hold = new Promise(() => {});
    expect(await service.authenticate(secret)).toBeDefined();
    await vi.waitFor(() => expect(row.saves).toBe(saves + 1));
    await vi.advanceTimersByTimeAsync(5_000);
    row.hold = undefined;
    await service.revokeApiKey(api_key.key_id, service.rootPrincipal());
    expect(row.current!.state.api_keys[0]).toMatchObject({ active: false });
    expect(await service.authenticate(secret)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["is lost", "is made after all"])("does not claim a change whose save took too long and %s", async (outcome) => {
    vi.useFakeTimers({ toFake: [...CLOCKS, "setTimeout", "clearTimeout"] });
    const row = new SharedRow();
    const service = await server(row);
    const { api_key, secret } = await keyOn(service);
    const saves = row.saves;
    const slow = gate();
    row.hold = slow.closed;
    const revoked = service.revokeApiKey(api_key.key_id, service.rootPrincipal());
    const refused = expect(revoked).rejects.toMatchObject({
      status: 503, code: "access_change_unconfirmed", message: expect.stringMatching(/check.*try again/i)
    });
    await vi.waitFor(() => expect(row.saves).toBe(saves + 1));
    await vi.advanceTimersByTimeAsync(5_000);
    await refused;
    expect(service.snapshot().api_keys[0]).toMatchObject({ active: true });
    row.hold = undefined;
    if (outcome === "is made after all") {
      slow.open();
      await vi.waitFor(() => expect(row.current!.state.api_keys[0]).toMatchObject({ active: false }));
      expect(await service.authenticate(secret)).toBeUndefined();
    }
    const loads = row.loads;
    await service.revokeApiKey(api_key.key_id, service.rootPrincipal());
    expect(row.loads).toBeGreaterThanOrEqual(outcome === "is lost" ? loads + 1 : loads);
    slow.open();
    await service.recordAudit(service.rootPrincipal(), "test.write", "test");
    expect(row.current!.state.api_keys).toEqual([expect.objectContaining({ active: false })]);
    expect(row.current!.state.audit.filter(({ action }) => action === "access.api_key.revoked")).toHaveLength(1);
  });

  it("does not bring a revoked key back when a slow read finishes after the revocation", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS] });
    const row = new SharedRow();
    const service = await server(row);
    const { api_key, secret } = await keyOn(service);
    const revoking = gate();
    const reading = gate();
    row.hold = revoking.closed;
    const saves = row.saves;
    const revoked = service.revokeApiKey(api_key.key_id, service.rootPrincipal());
    await vi.waitFor(() => expect(row.saves).toBe(saves + 1));
    later(2_001);
    const loads = row.loads;
    row.holdAnswers = reading.closed;
    const during = service.authenticate(secret);
    await vi.waitFor(() => expect(row.loads).toBe(loads + 1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    row.holdAnswers = undefined;
    revoking.open();
    await revoked;
    reading.open();
    expect(await during).toBeUndefined();
    expect(service.snapshot().api_keys[0]).toMatchObject({ active: false });
  });

  it("keeps a newer revocation it has read when its own earlier save reports late", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS] });
    const row = new SharedRow();
    const first = await server(row);
    const { api_key, secret } = await keyOn(first);
    const second = await server(row);
    const answering = gate();
    row.holdAnswers = answering.closed;
    const revision = row.current!.revision;
    const recorded = first.recordAudit(first.rootPrincipal(), "test.write", "test");
    await vi.waitFor(() => expect(row.current!.revision).toBe(revision + 1));
    row.holdAnswers = undefined;
    await second.revokeApiKey(api_key.key_id, second.rootPrincipal());
    later(2_001);
    expect(await first.authenticate(secret)).toBeUndefined();
    answering.open();
    await recorded;
    expect(first.snapshot().api_keys[0]).toMatchObject({ active: false });
    expect(await first.authenticate(secret)).toBeUndefined();
  });

  it("still notices changes and outages after the computer's clock is set back", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS] });
    const row = new SharedRow();
    const first = await server(row);
    const second = await server(row);
    const { api_key, secret } = await keyOn(first);
    const other = await keyOn(first, "other");
    later(2_001);
    expect(await second.authenticate(secret)).toBeDefined();
    await vi.waitFor(() => expect(row.current!.state.api_keys.some(({ last_used_at }) => last_used_at)).toBe(true));
    const used = row.current!.state.api_keys.find(({ key_id }) => key_id === api_key.key_id)!.last_used_at;
    vi.setSystemTime(Date.now() - 3_600_000);
    later(61_000);
    expect(await second.authenticate(secret)).toBeDefined();
    await vi.waitFor(() => expect(row.current!.state.api_keys.find(({ key_id }) =>
      key_id === api_key.key_id)!.last_used_at).not.toBe(used));
    await first.revokeApiKey(api_key.key_id, first.rootPrincipal());
    later(2_001);
    expect(await second.authenticate(secret)).toBeUndefined();
    row.failure = new Error("connection lost");
    later(31_000);
    await expect(second.authenticate(other.secret)).rejects.toMatchObject(unavailable);
  });

  it("lists what another server changed, without waiting long for a database that does not answer", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS, "setTimeout", "clearTimeout"] });
    const row = new SharedRow();
    const first = await server(row);
    const second = await server(row);
    await keyOn(first);
    later(2_001);
    expect((await second.latestSnapshot()).api_keys).toHaveLength(1);
    row.failure = new Error("connection lost");
    later(60_000);
    expect((await second.latestSnapshot()).api_keys).toHaveLength(1);
    row.failure = undefined;
    row.holdLoads = new Promise(() => {});
    later(2_001);
    const listed = second.latestSnapshot();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await listed).api_keys).toHaveLength(1);
  });

  it("saves a last-used time before it closes", async () => {
    const row = new SharedRow();
    const service = await server(row);
    const { secret } = await keyOn(service);
    await service.authenticate(secret);
    await service.close();
    expect(row.current!.state.api_keys[0]!.last_used_at).toBeDefined();
  });

  it("never undoes a revocation made on another server", async () => {
    const row = new SharedRow();
    const first = await server(row);
    const { api_key, secret } = await keyOn(first);
    const second = await server(row);
    await first.revokeApiKey(api_key.key_id, first.rootPrincipal());
    await second.authenticate(secret);
    await second.recordAudit(second.rootPrincipal(), "test.write", "test");
    await second.close();
    expect(row.current!.state.api_keys[0]).toMatchObject({ active: false, revoked_at: expect.any(String) });
    expect(await second.authenticate(secret)).toBeUndefined();
  });

  it("sees keys made and revoked on another server within two seconds", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS] });
    const row = new SharedRow();
    const first = await server(row);
    const second = await server(row);
    const { api_key, secret } = await keyOn(first);
    later(2_001);
    expect(await second.authenticate(secret)).toBeDefined();
    await first.revokeApiKey(api_key.key_id, first.rootPrincipal());
    later(2_001);
    expect(await second.authenticate(secret)).toBeUndefined();
  });

  it("reads the database once for many requests with an unknown key", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS] });
    const row = new SharedRow();
    const service = await server(row);
    later(2_001);
    const before = row.loads;
    await Promise.all(Array.from({ length: 20 }, () => service.authenticate("not-a-key")));
    await service.authenticate("not-a-key");
    expect(row.loads).toBe(before + 1);
  });

  it("can revoke a key made on another server when only the root key is in use", async () => {
    vi.useFakeTimers({ toFake: [...CLOCKS] });
    const row = new SharedRow();
    const first = await server(row);
    const second = await server(row);
    const { api_key } = await keyOn(first);
    later(2_001);
    await second.revokeApiKey(api_key.key_id, second.rootPrincipal());
    expect(row.current!.state.api_keys[0]).toMatchObject({ active: false });
  });

  it("applies a change on top of what another server saved first", async () => {
    const row = new SharedRow();
    const first = await server(row);
    const second = await server(row);
    await keyOn(first, "made on the first");
    await keyOn(second, "made on the second");
    await second.upsertUser({ email: "a@example.test", role: "viewer" }, second.rootPrincipal());
    await expect(first.upsertUser({ email: "a@example.test", role: "viewer" }, first.rootPrincipal()))
      .rejects.toMatchObject({ code: "conflict" });
    expect(row.current!.state.api_keys.map(({ name }) => name).sort())
      .toEqual(["made on the first", "made on the second"]);
    expect(first.snapshot()).toEqual(second.snapshot());
  });

  it("checks a change again after another server got there first", async () => {
    const row = new SharedRow();
    const first = await server(row);
    const { api_key } = await keyOn(first);
    const second = await server(row);
    await first.revokeApiKey(api_key.key_id, first.rootPrincipal());
    await expect(second.rotateApiKey({ key_id: api_key.key_id }, second.rootPrincipal()))
      .rejects.toThrowError(/not active/);
    expect(row.current!.state.api_keys).toHaveLength(1);
  });

  it("keeps every audit entry when many are recorded at once", async () => {
    const row = new SharedRow();
    const services = [await server(row), await server(row)];
    await Promise.all(services.flatMap((service, index) => Array.from({ length: 10 }, (_, entry) =>
      service.recordAudit(service.rootPrincipal(), `test.${index}.${entry}`, "test"))));
    expect(new Set(row.current!.state.audit.map(({ action }) => action)).size).toBe(20);
  });

  it("forgets a change that could not be saved", async () => {
    const row = new SharedRow();
    const service = await server(row);
    row.failure = new Error("disk full");
    await expect(keyOn(service)).rejects.toThrowError(/disk full/);
    row.failure = undefined;
    expect(service.snapshot()).toMatchObject({ api_keys: [], audit: [] });
    await keyOn(service);
    expect(row.current!.state.api_keys).toHaveLength(1);
  });
});

describe("the rights behind a change to users and keys", () => {
  type Change = [string, (service: AccessControlService, actor: TenantPrincipal, ids: { key: string; user: string }) => Promise<unknown>];
  const downtown = { allowed_location_ids: ["downtown"] };
  const changes: Change[] = [
    ["create a key", (service, actor) =>
      service.createApiKey({ name: "new", role: "integration", ...downtown }, actor)],
    ["rotate a key", (service, actor, { key }) => service.rotateApiKey({ key_id: key }, actor)],
    ["revoke a key", (service, actor, { key }) => service.revokeApiKey(key, actor)],
    ["add a user", (service, actor) =>
      service.upsertUser({ email: "new@example.test", role: "viewer", ...downtown }, actor)],
    ["edit a user", (service, actor, { user }) =>
      service.upsertUser({ user_id: user, email: "staff@example.test", role: "admin" }, actor)]
  ];

  /** The first server still holds the actor as it was. The change below is saved by the second. */
  async function staleActor(kind: "key" | "user") {
    const row = new SharedRow();
    const first = await server(row);
    const root = first.rootPrincipal();
    const key = (await first.createApiKey({ name: "till", role: "integration", ...downtown }, root)).api_key.key_id;
    const user = (await first.upsertUser({ email: "staff@example.test", role: "viewer", ...downtown }, root)).user_id;
    const id = kind === "key"
      ? (await first.createApiKey({ name: "actor", role: "admin" }, root)).api_key.key_id
      : (await first.upsertUser({ email: "actor@example.test", role: "admin" }, root)).user_id;
    const actor = kind === "key" ? await first.principalForApiKey(id) : first.principalForUser(id);
    const edit = (fields: Partial<TenantApiKey & TenantUser>) => {
      const state = row.current!.state;
      row.current = {
        revision: row.current!.revision + 1,
        state: {
          ...state,
          api_keys: state.api_keys.map((entry) => entry.key_id === id ? { ...entry, ...fields } : entry),
          users: state.users.map((entry) => entry.user_id === id ? { ...entry, ...fields } : entry)
        }
      };
    };
    return { row, first, actor: actor!, ids: { key, user }, id, edit };
  }

  it.each(changes)("must still exist to %s after another server revoked the key", async (_, change) => {
    const { row, first, actor, ids, id } = await staleActor("key");
    const second = await server(row);
    await second.revokeApiKey(id, second.rootPrincipal());
    const saved = structuredClone(row.current);
    await expect(change(first, actor, ids)).rejects.toMatchObject({ status: 403 });
    expect(row.current).toEqual(saved);
  });

  const narrowed: Array<["key" | "user", string, Partial<TenantApiKey & TenantUser>]> = [
    ["key", "has expired", { expires_at: "2020-01-01T00:00:00.000Z" }],
    ["key", "has a smaller role", { role: "viewer" }],
    ["key", "has other locations", { allowed_location_ids: ["airport"] }],
    ["user", "is switched off", { active: false }],
    ["user", "has a smaller role", { role: "viewer" }],
    ["user", "has other locations", { allowed_location_ids: ["airport"] }]
  ];
  it.each(narrowed.flatMap(([kind, what, fields]) =>
    changes.map(([name, change]) => [kind, what, name, fields, change] as const)
  ))("refuses when the %s now %s: %s", async (kind, _what, _name, fields, change) => {
    const { row, first, actor, ids, edit } = await staleActor(kind);
    edit(fields);
    const saved = structuredClone(row.current);
    await expect(change(first, actor, ids)).rejects.toMatchObject({ status: 403 });
    expect(row.current).toEqual(saved);
  });

  it.each(changes)("lets a current key %s on a server that is behind", async (_, change) => {
    const { first, actor, ids, edit } = await staleActor("key");
    edit({ name: "renamed" });
    await expect(change(first, actor, ids)).resolves.not.toThrow();
  });
});
