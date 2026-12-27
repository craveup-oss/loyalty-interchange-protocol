import { StateRevisionConflictError, type AsyncStateStore, type VersionedState } from "@loyalty-interchange/storage";
import { SecretBox, type SettingsState } from "@loyalty-interchange/server";

export const MASTER = "example-master-key-for-unit-tests-0001";
export const OTHER_MASTER = "example-master-key-for-unit-tests-0002";
export const PASSWORD = "example-connection-password-9876";

/** A settings store in memory that refuses stale writes like the real ones. */
export class MemoryStore implements AsyncStateStore<SettingsState> {
  public current: VersionedState<SettingsState> | null = null;
  public failNextSave = false;
  /** How many of the next saves lose to another server, as if it saved first each time. */
  public conflicts = 0;
  public saves = 0;
  public closed = false;

  public async load(): Promise<VersionedState<SettingsState> | null> {
    return this.current ? structuredClone(this.current) : null;
  }

  public async save(state: SettingsState, expectedRevision?: number): Promise<number> {
    this.saves += 1;
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new Error("disk full");
    }
    const actual = this.current?.revision ?? 0;
    if (this.conflicts > 0) {
      this.conflicts -= 1;
      throw new StateRevisionConflictError(expectedRevision ?? actual, actual + 1);
    }
    if (expectedRevision !== undefined && expectedRevision !== actual) {
      throw new StateRevisionConflictError(expectedRevision, actual);
    }
    this.current = { state: structuredClone(state), revision: actual + 1 };
    return actual + 1;
  }

  public async clear(): Promise<void> {
    this.current = null;
  }

  public async close(): Promise<void> {
    this.closed = true;
  }
}

export const box = (master = MASTER): SecretBox =>
  new SecretBox({ source: { kind: "environment", key: master }, scope: "test" });
