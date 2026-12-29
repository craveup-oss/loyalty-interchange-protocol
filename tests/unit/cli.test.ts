import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import { startReferenceServer } from "@loyalty-interchange/server";
import {
  defaultConfig,
  formatReport,
  formatServerReady,
  initializeConfig,
  readConfig,
  runBaselineConformance,
  runDoctor,
  schemaNames,
  startMockServer,
  validateFile
} from "@loyalty-interchange/cli";
import { nextFreePort } from "../../packages/cli/src/launch.js";
import { makeProgram } from "../fixtures.js";

const execFileAsync = promisify(execFile);
const cliEntry = resolve(import.meta.dirname, "../../packages/cli/dist/cli.js");

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), "lip-cli-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

describe("lip CLI configuration", () => {
  it("initializes, reads, protects, and force-replaces configuration", async () => {
    const directory = await temporaryDirectory();
    const target = await initializeConfig(directory);
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual(defaultConfig);
    expect(await readConfig(directory)).toEqual(defaultConfig);

    await expect(initializeConfig(directory)).rejects.toThrow(/Refusing to overwrite/);
    await writeFile(target, "{}\n", "utf8");
    await initializeConfig(directory, { force: true });
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual(defaultConfig);
  });

  it("returns undefined when no local configuration exists", async () => {
    expect(await readConfig(await temporaryDirectory())).toBeUndefined();
  });
});

describe("lip validate", () => {
  it("validates a checked-in order and lists the schema", async () => {
    const file = resolve(import.meta.dirname, "../../spec/examples/paid-order.json");
    const result = await validateFile(file, "FoodserviceOrder");
    expect(result).toMatchObject({ ok: true, schema: "FoodserviceOrder", issues: [] });
    expect(schemaNames()).toContain("FoodserviceOrder");
  });

  it("reports malformed JSON, schema violations, and unknown schemas", async () => {
    const directory = await temporaryDirectory();
    const malformed = resolve(directory, "malformed.json");
    const invalid = resolve(directory, "invalid.json");
    await writeFile(malformed, "{not-json", "utf8");
    await writeFile(invalid, "{}\n", "utf8");

    expect(await validateFile(malformed, "FoodserviceOrder")).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ keyword: "json" })]
    });
    expect(await validateFile(invalid, "FoodserviceOrder")).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ keyword: "required" })])
    });
    await expect(validateFile(invalid, "MissingSchema")).rejects.toThrow(/Unknown schema/);
  });
});

describe("lip diagnostics", () => {
  it("passes doctor and baseline conformance against the mock server", async () => {
    const running = await startMockServer({ host: "127.0.0.1", port: 0, apiKey: "cli-test-key" });
    try {
      const doctor = await runDoctor({ baseUrl: `${running.url}/`, apiKey: "cli-test-key" });
      expect(doctor.ok).toBe(true);
      expect(doctor.checks).toHaveLength(3);
      expect(formatReport(doctor)).toContain("PASS");

      const conformance = await runBaselineConformance({
        baseUrl: running.url,
        apiKey: "cli-test-key"
      });
      expect(conformance.ok).toBe(true);
      expect(conformance.checks).toHaveLength(5);
    } finally {
      await running.close();
    }
  });

  it("serves the location registry admin surface from the mock server", async () => {
    const running = await startMockServer({ host: "127.0.0.1", port: 0, apiKey: "cli-loc-key" });
    try {
      const listed = await fetch(`${running.url}/admin/api/v1/locations`, {
        headers: { authorization: "Bearer cli-loc-key" }
      });
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({
        locations: [expect.objectContaining({ location_id: "location-014" })]
      });
      const report = await fetch(`${running.url}/admin/api/v1/reports/locations`, {
        headers: { authorization: "Bearer cli-loc-key" }
      });
      expect(report.status).toBe(200);
    } finally {
      await running.close();
    }
  });

  it("returns actionable failures for a bad credential or unreachable server", async () => {
    const running = await startMockServer({ host: "127.0.0.1", port: 0, apiKey: "right-api-key" });
    try {
      const report = await runDoctor({ baseUrl: running.url, apiKey: "wrong-api-key" });
      expect(report.ok).toBe(false);
      expect(report.checks).toContainEqual(expect.objectContaining({
        name: "authentication and capabilities",
        ok: false,
        detail: expect.stringContaining("HTTP 401")
      }));
      expect(formatReport(report)).toContain("FAIL");
    } finally {
      await running.close();
    }

    const unreachable = await runDoctor({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "unused-api-key"
    });
    expect(unreachable.ok).toBe(false);
    expect(unreachable.checks.every((check) => !check.ok)).toBe(true);
  });
});

describe("lip cloud-verify command", () => {
  beforeAll(async () => {
    await execFileAsync("npm", ["run", "build", "--workspace", "@loyalty-interchange/cli"], {
      cwd: resolve(import.meta.dirname, "../..")
    });
  }, 120_000);

  async function seededServer() {
    const engine = new LoyaltyEngine(makeProgram());
    const ctx = (key: string) => ({
      protocol_version: "1.0" as const,
      profile: "foodservice/1.0" as const,
      request_id: `req-${key}`,
      idempotency_key: key,
      occurred_at: "2026-07-18T00:00:00.000Z",
      source: { system: "seed" }
    });
    engine.enroll({
      context: ctx("seed-enroll"),
      program_id: "demo-foodservice",
      identity: { type: "token", value: "known-guest" },
      member_id: "member-001"
    });
    const server = await startReferenceServer(engine, { apiKey: "cloud-verify-cli-key", port: 0 });
    return { server, apiKey: "cloud-verify-cli-key" };
  }

  it("prints doctor, conformance, and member reports and exits 0 when expectations match", async () => {
    const { server, apiKey } = await seededServer();
    try {
      const { stdout } = await execFileAsync(process.execPath, [
        cliEntry,
        "cloud-verify",
        server.url,
        "--api-key", apiKey,
        "--program-id", "demo-foodservice",
        "--expect-member", "known-guest",
        "--expect-available", "0"
      ]);
      expect(stdout).toContain("OpenRegulars diagnostics");
      expect(stdout).toContain("known member available: expected 0, got 0");
    } finally {
      await server.close();
    }
  });

  it("frees the database when the port is taken", async () => {
    const options = {
      host: "127.0.0.1", port: 0, apiKey: "lip-dev-key",
      databasePath: resolve(await temporaryDirectory(), "retry.db")
    };
    const other = await startMockServer({ ...options, databasePath: ":memory:" });
    const port = Number(new URL(other.url).port);
    await expect(startMockServer({ ...options, port })).rejects.toThrow(/EADDRINUSE/);
    await other.close();
    await (await startMockServer(options)).close();
  });

  it("explains a database that is in use without a stack trace", async () => {
    const database = resolve(await temporaryDirectory(), "busy.db");
    const running = await startMockServer({
      host: "127.0.0.1", port: 0, apiKey: "lip-dev-key", databasePath: database
    });
    try {
      const failure = await execFileAsync(process.execPath, [
        cliEntry, "serve", "--database", database, "--port", "1"
      ]).catch((error: { code: number; stderr: string }) => error) as { code: number; stderr: string };
      expect(failure.code).toBe(1);
      expect(failure.stderr.trim().split("\n")).toEqual([expect.stringMatching(/^\[fail\] .*already in use/)]);
    } finally {
      await running.close();
    }
  });

  it("backs up a running server's database, lists the backup, and restores only once stopped", async () => {
    const database = resolve(await temporaryDirectory(), "live.db");
    const running = await startMockServer({
      host: "127.0.0.1", port: 0, apiKey: "lip-dev-key", databasePath: database
    });
    let backupPath: string;
    try {
      const made = await execFileAsync(process.execPath, [cliEntry, "backup", "now", "--database", database]);
      backupPath = /^Backup made: (.+\.db) \(/m.exec(made.stdout)![1]!;
      const listed = await execFileAsync(process.execPath, [cliEntry, "backup", "list", "--database", database]);
      expect(listed.stdout).toContain(backupPath.split("/").at(-1));

      const refused = await execFileAsync(process.execPath, [
        cliEntry, "backup", "restore", backupPath, "--database", database, "--yes"
      ]).catch((error: { code: number; stderr: string }) => error) as { code: number; stderr: string };
      expect(refused.code).toBe(1);
      expect(refused.stderr).toMatch(/^\[fail\] .*Stop the server, then restore/);
    } finally {
      await running.close();
    }
    const unconfirmed = await execFileAsync(process.execPath, [
      cliEntry, "backup", "restore", backupPath, "--database", database
    ]).catch((error: { code: number; stderr: string }) => error) as { code: number; stderr: string };
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.stderr).toMatch(/no terminal to confirm in.*--yes/);

    const restored = await execFileAsync(process.execPath, [
      cliEntry, "backup", "restore", backupPath, "--database", database, "--yes"
    ]);
    expect(restored.stdout).toMatch(/Anything earned or redeemed after this backup was made will be gone/);
    expect(restored.stdout).toMatch(/^Restored\./m);
  });

  it("exits non-zero when the known member's balance does not match", async () => {
    const { server, apiKey } = await seededServer();
    try {
      await expect(execFileAsync(process.execPath, [
        cliEntry,
        "cloud-verify",
        server.url,
        "--api-key", apiKey,
        "--program-id", "demo-foodservice",
        "--expect-member", "known-guest",
        "--expect-available", "999"
      ])).rejects.toMatchObject({ code: 1 });
    } finally {
      await server.close();
    }
  });
});

describe("lip serve write-freeze", () => {
  it("starts frozen when writeFrozen is set and reports write_frozen on /health", async () => {
    const running = await startMockServer({
      host: "127.0.0.1",
      port: 0,
      apiKey: "cli-test-key",
      writeFrozen: true
    });
    try {
      const response = await fetch(`${running.url}/health`);
      const body = await response.json();
      expect(body).toMatchObject({ write_frozen: true });
    } finally {
      await running.close();
    }
  });

  it("starts unfrozen by default", async () => {
    const running = await startMockServer({ host: "127.0.0.1", port: 0, apiKey: "cli-test-key" });
    try {
      const response = await fetch(`${running.url}/health`);
      const body = await response.json();
      expect(body).toMatchObject({ write_frozen: false });
    } finally {
      await running.close();
    }
  });
});

describe("lip serve local webhook policy", () => {
  it("requires the explicit development opt-in for a loopback webhook", async () => {
    const previousUrl = process.env.LIP_WEBHOOK_URL;
    const previousSecret = process.env.LIP_WEBHOOK_SECRET;
    process.env.LIP_WEBHOOK_URL = "http://127.0.0.1:1/hooks";
    process.env.LIP_WEBHOOK_SECRET = "cli-local-webhook-secret";

    try {
      await expect(startMockServer({
        host: "127.0.0.1",
        port: 0,
        apiKey: "cli-test-key"
      })).rejects.toThrow(/must use HTTPS/);

      const running = await startMockServer({
        host: "127.0.0.1",
        port: 0,
        apiKey: "cli-test-key",
        allowPrivateWebhookNetworks: true
      });
      await running.close();
    } finally {
      if (previousUrl === undefined) delete process.env.LIP_WEBHOOK_URL;
      else process.env.LIP_WEBHOOK_URL = previousUrl;
      if (previousSecret === undefined) delete process.env.LIP_WEBHOOK_SECRET;
      else process.env.LIP_WEBHOOK_SECRET = previousSecret;
    }
  });
});

describe("lip terminal presentation", () => {
  const details = {
    adminUrl: "http://127.0.0.1:3210/admin/",
    apiBaseUrl: "http://127.0.0.1:3210",
    databasePath: ".lip/reference.db",
    discoveryUrl: "http://127.0.0.1:3210/.well-known/lip",
    doctorCommand: "lip doctor",
    testCommand: "lip test"
  };

  it("formats a clear local server startup screen", () => {
    const output = formatServerReady({ ...details, apiKey: "lip-dev-key" }, { color: false });

    expect(output).toContain("OpenRegulars local sandbox");
    expect(output).toContain("[ready] Reference API and Admin dashboard are running.");
    expect(output).toContain("Admin      http://127.0.0.1:3210/admin/");
    expect(output).toContain("Key        lip-dev-key");
    expect(output).toContain("Run diagnostics: lip doctor");
    expect(output).toContain("Authorization: Bearer lip-dev-key");
  });

  it("says where a key of the owner's own comes from, without showing it", () => {
    const output = formatServerReady({ ...details, apiKey: "synthetic-owner-key" }, { color: false });
    expect(output).not.toMatch(/synthetic|owner-key/);
    expect(output).toContain("Key        set with --api-key (not shown)");
    expect(output).toContain('-H "Authorization: Bearer $LIP_API_KEY"');
  });

  const cliSource = fileURLToPath(new URL("../../packages/cli/src/cli.ts", import.meta.url));
  const serverSource = fileURLToPath(new URL("../../packages/server/src/cli.ts", import.meta.url));

  async function startupOutput(args: string[], environment: Record<string, string>, whileRunning?: () => Promise<void>): Promise<string> {
    const directory = await temporaryDirectory();
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), ...args], {
      cwd: directory,
      env: { PATH: process.env.PATH, HOME: directory, HOST: "127.0.0.1", LIP_DATABASE_PATH: resolve(directory, "startup.db"), ...environment }
    });
    let output = "";
    try {
      await new Promise<void>((done, fail) => {
        const read = (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes("Press Ctrl+C")) done();
        };
        child.stdout.on("data", read);
        child.stderr.on("data", read);
        child.once("close", () => fail(new Error(output)));
      });
      await whileRunning?.();
      return output;
    } finally {
      if (child.exitCode === null) {
        child.kill();
        await once(child, "exit");
      }
    }
  }

  it("prints no part of a chosen key when `lip serve` starts, in commands either", async () => {
    const port = String(await nextFreePort("127.0.0.1", 45_310));
    const output = await startupOutput([cliSource, "serve", "--port", port, "--api-key", "synthetic-owner-key"], {});
    expect(output).not.toMatch(/synthetic|owner-key/);
    expect(output).toContain("set with --api-key (not shown)");
    expect(output).toMatch(new RegExp(`lip doctor http://127\\.0\\.0\\.1:${port}\\n`));
  }, 30_000);

  it.each([
    ["serve", []], ["mock", []], ["quickstart", ["--no-open"]]
  ])("takes the key for `lip %s` from LIP_API_KEY when --api-key is absent", async (name, extra) => {
    const port = String(await nextFreePort("127.0.0.1", 45_330));
    const output = await startupOutput([cliSource, name, "--port", port, ...extra], { LIP_API_KEY: "synthetic-owner-key" }, async () => {
      const read = (key: string) => fetch(`http://127.0.0.1:${port}/lip/v1/capabilities`, { headers: { authorization: `Bearer ${key}` } });
      expect((await read("synthetic-owner-key")).status).toBe(200);
      expect((await read("lip-dev-key")).status).toBe(401);
    });
    expect(output).not.toMatch(/synthetic|owner-key|lip-dev-key/);
    expect(output).toContain("set with LIP_API_KEY (not shown)");
    expect(output).not.toContain("--api-key");
  }, 30_000);

  it.each([["serve", []], ["mock", []], ["quickstart", ["--no-open"]]])("treats an empty LIP_API_KEY as unset for `lip %s`", async (name, extra) => {
    const port = String(await nextFreePort("127.0.0.1", 45_370));
    expect(await startupOutput([cliSource, name, "--port", port, ...extra], { LIP_API_KEY: "" })).toMatch(/Key\s+lip-dev-key/);
  }, 30_000);

  it.each([
    ["an argument it does not expect", ["serve", "synthetic-owner-key"], {}, /too many arguments/],
    ["a second argument it does not expect", ["doctor", "http://127.0.0.1:9", "synthetic-owner-key"], {}, /too many arguments/],
    ["a key that cannot be sent", ["doctor", "http://127.0.0.1:9", "--api-key", "synthetic\nowner-key"], {}, /key .*cannot be sent/],
    ["a key from the environment that cannot be sent", ["test", "http://127.0.0.1:9"], { LIP_API_KEY: "synthetic\nowner-key" }, /key .*cannot be sent/]
  ])("does not repeat %s", async (_name, args, environment, message) => {
    const failure = await startupOutput([cliSource, ...args], environment).then(() => undefined, (error: Error) => error.message);
    expect(failure).toMatch(message);
    expect(failure).not.toMatch(/synthetic|owner/);
  }, 30_000);

  it("prefers --api-key to LIP_API_KEY", async () => {
    const port = String(await nextFreePort("127.0.0.1", 45_350));
    const output = await startupOutput([cliSource, "serve", "--port", port, "--api-key", "lip-dev-key"], { LIP_API_KEY: "synthetic-owner-key" });
    expect(output).toMatch(/Key\s+lip-dev-key/);
  }, 30_000);

  it.each([
    [["serve", "--api-kye=synthetic-owner-key"], "--api-kye"],
    [["doctor", "--api_key=synthetic=owner'key\nowner-key"], "--api_key"],
    [["serve", "-Ksynthetic-owner-key"], "-K"],
    [["doctor", "-Ksynthetic'owner=key\nowner-key"], "-K"]
  ])("does not repeat the value of an option it does not know", async (args, option) => {
    const failure = await startupOutput([cliSource, ...args], {}).then(() => undefined, (error: Error) => error.message);
    expect(failure).toContain(`unknown option '${option}'`);
    expect(failure).not.toMatch(/synthetic|owner/);
  }, 30_000);

  it("prints the server's key only when it is the local default", async () => {
    const [chosen, standard] = await Promise.all([
      startupOutput([serverSource], { PORT: "0", LIP_API_KEY: "synthetic-owner-key" }),
      startupOutput([serverSource], { PORT: "0" })
    ]);
    expect(chosen).not.toMatch(/synthetic|owner-key/);
    expect(chosen).toContain("set with LIP_API_KEY (not shown)");
    expect(standard).toMatch(/Key\s+lip-dev-key/);
  }, 30_000);
});
