import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PostgresJsonStateStore } from "@loyalty-interchange/storage-postgres";
import {
  SecretBox,
  SettingsError,
  SettingsService,
  createPostgresProtocolPlatform,
  productVersion,
  settingsSection,
  type SettingsState
} from "@loyalty-interchange/server";
import { makeMembershipProgram } from "../fixtures.js";

const postgresDescribe = process.env["LIP_TEST_POSTGRES_URL"] ? describe : describe.skip;
const MASTER = "example-master-key-for-unit-tests-0001";
const PASSWORD = "example-connection-password-9876";

const receipts = settingsSection<{ from: string }>({
  id: "receipts",
  defaults: () => ({ from: "" }),
  validate(input, current) {
    const from = input["from"] ?? current.from;
    if (typeof from !== "string") throw new SettingsError("Enter a sending address.");
    return { from };
  },
  secrets: { api_key: { label: "API key" } },
  facts: ({ values }) => ({ on: values.from !== "", main: values.from || "Not sending" })
});

postgresDescribe("settings on Postgres", () => {
  const connectionString = process.env["LIP_TEST_POSTGRES_URL"]!;

  async function open(tenantId: string, master = MASTER): Promise<SettingsService> {
    const store = new PostgresJsonStateStore<SettingsState>({ connectionString, tenantId, key: "settings" });
    await store.migrate();
    return SettingsService.create({
      store,
      secrets: new SecretBox({ source: { kind: "environment", key: master }, scope: tenantId }),
      sections: [receipts]
    });
  }

  it("keeps a section and its encrypted secret across a restart", async () => {
    const tenantId = `test-settings-${randomUUID()}`;
    const first = await open(tenantId);
    await first.update("receipts", { values: { from: "hello@example.test" }, secrets: { api_key: PASSWORD } });
    await first.close();

    const second = await open(tenantId);
    try {
      expect(second.read("receipts")).toEqual({ from: "hello@example.test" });
      expect(second.secret("receipts", "api_key")).toBe(PASSWORD);
      expect(JSON.stringify(await second.view())).not.toContain(PASSWORD);
    } finally {
      await second.close();
    }

    const otherKey = await open(tenantId, "example-master-key-for-unit-tests-0002");
    const otherTenant = await open(`test-settings-${randomUUID()}`);
    try {
      expect((await otherKey.view()).sections["receipts"]!.secrets["api_key"])
        .toEqual({ set: false, unreadable: true });
      expect((await otherTenant.view()).sections["receipts"]!.secrets["api_key"]).toEqual({ set: false });
    } finally {
      await otherKey.close();
      await otherTenant.close();
    }
  });

  it("applies a change on top of what another server saved", async () => {
    const tenantId = `test-settings-${randomUUID()}`;
    const here = await open(tenantId);
    const there = await open(tenantId);
    try {
      await there.update("receipts", { secrets: { api_key: PASSWORD } });
      const { section: saved } = await here.update("receipts", { values: { from: "hello@example.test" } });

      expect(saved.secrets["api_key"]).toEqual({ set: true, last4: "9876" });
      expect((await there.view()).sections["receipts"]!.values).toEqual({ from: "hello@example.test" });
    } finally {
      await here.close();
      await there.close();
    }
  });

  it("is part of the Postgres platform and says when the secret key is missing", async () => {
    const options = {
      connectionString,
      tenantId: `test-settings-${randomUUID()}`,
      seed: false,
      program: makeMembershipProgram()
    };
    const withoutKey = await createPostgresProtocolPlatform({ ...options, secretKey: "" });
    try {
      const view = await withoutKey.settings.view();
      expect(view.secret_storage).toMatchObject({ available: false, source: "missing" });
      expect(view.secret_storage.message).toContain("LIP_SECRET_KEY");
      expect(view.sections["about"]!.info).toMatchObject({
        version: productVersion(),
        database: { driver: "postgres", persistent: true, size_bytes: expect.any(Number) }
      });
    } finally {
      await withoutKey.close();
    }

    const withKey = await createPostgresProtocolPlatform({ ...options, secretKey: MASTER });
    try {
      expect((await withKey.settings.view()).secret_storage).toEqual({ available: true, source: "environment" });
    } finally {
      await withKey.close();
    }
  });
});
