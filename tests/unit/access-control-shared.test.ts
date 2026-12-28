import { afterEach, describe, expect, it, vi } from "vitest";
import { StateRevisionConflictError, type AsyncStateStore, type VersionedState } from "@loyalty-interchange/storage";
import { AccessControlService, type AccessControlState } from "@loyalty-interchange/server";

/** One database row that several servers open. Like Postgres, it answers later and refuses stale writes. */
class SharedRow {
  public current: VersionedState<AccessControlState> | null = null;
  public saves = 0;
  public loads = 0;
  public failure: Error | undefined;
  public hold: Promise<void> | undefined;

  public open(): AsyncStateStore<AccessControlState> {
    const pause = () => new Promise<void>((resolve) => setImmediate(resolve));
    return {
      load: async () => {
        this.loads += 1;
        await pause();
        if (this.failure) throw this.failure;
        return structuredClone(this.current);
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
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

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
    vi.useFakeTimers({ toFake: ["Date"] });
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

  it("still accepts a key when the database cannot be read or written", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const row = new SharedRow();
    const service = await server(row);
    const { secret } = await keyOn(service);
    row.failure = new Error("connection lost");
    later(60_000);
    expect(await service.authenticate(secret)).toBeDefined();
    row.failure = undefined;
    await service.close();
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
    vi.useFakeTimers({ toFake: ["Date"] });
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
    vi.useFakeTimers({ toFake: ["Date"] });
    const row = new SharedRow();
    const service = await server(row);
    later(2_001);
    const before = row.loads;
    await Promise.all(Array.from({ length: 20 }, () => service.authenticate("not-a-key")));
    await service.authenticate("not-a-key");
    expect(row.loads).toBe(before + 1);
  });

  it("can revoke a key made on another server when only the root key is in use", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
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
