import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { createPostgresPool } from "@loyalty-interchange/storage-postgres";
import { PostgresCredentialOperationStore } from "./credential-operation-store.js";
import { PostgresCustomerRepository } from "./customer-postgres-repository.js";
import { PostgresCloudRepository } from "./postgres-repository.js";

const connectionString = "postgres://nobody:not-a-real-password@127.0.0.1:1/none";
const poolOf = (owner: unknown) => (owner as { pool: Pool }).pool;

describe("a dropped database connection", () => {
  it.each([
    ["control plane", () => poolOf(new PostgresCloudRepository({ connectionString }))],
    ["customer accounts", () => poolOf(new PostgresCustomerRepository({ connectionString }))],
    ["credential operations", () => poolOf(new PostgresCredentialOperationStore({ connectionString }))],
    ["customer runtimes", () => createPostgresPool({ connectionString })]
  ])("is logged without details and does not end the process: %s", async (_, open) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = open();
    try {
      const lost = Object.assign(new Error(`lost ${connectionString}`), { code: "57P01" });
      expect(() => pool.emit("error", lost, undefined as never)).not.toThrow();
      expect(logged.mock.calls).toEqual([['{"event":"postgres_connection_lost","code":"57P01"}']]);
    } finally {
      logged.mockRestore();
      await pool.end();
    }
  });
});
