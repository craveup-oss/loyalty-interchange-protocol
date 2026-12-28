import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { startMockServer } from "@loyalty-interchange/cli";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import { assertPublishedKeyIsLocal, startReferenceServer } from "@loyalty-interchange/server";
import { makeProgram } from "../fixtures.js";

const PUBLISHED = ["lip-dev-key", "lip-local-compose-key-change-me", "lip-cloud-dev-key"];

function ask(url: string, host: string, path = "/health", key?: string) {
  const { hostname, port } = new URL(url);
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const sent = request({
      hostname, port, path, setHost: false, headers: { host, ...(key ? { authorization: `Bearer ${key}` } : {}) }
    }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(text) as Record<string, unknown> }));
    });
    sent.on("error", reject);
    sent.end();
  });
}

describe("published development keys", () => {
  it.each(PUBLISHED)("answer only at this computer's own address with %s", async (apiKey) => {
    const running = await startReferenceServer(new LoyaltyEngine(makeProgram()), { apiKey });
    try {
      for (const host of ["localhost", "LOCALHOST:3210", "127.0.0.1", "127.0.0.1:41000", "[::1]", "[::1]:3210"]) {
        expect((await ask(running.url, host)).status, host).toBe(200);
        expect((await ask(running.url, host, "/lip/v1/capabilities", apiKey)).status, host).toBe(200);
      }
      for (const host of [
        "rewards.example.test", "192.168.1.20:3210", "lip:3210", "0.0.0.0:3210", "", "127.0.0.1.example.test",
        "localhost.example.test", "example.test:127.0.0.1", "127.0.0.1@example.test", "localhost:3210.example.test"
      ]) {
        for (const path of ["/health", "/admin/api/v1/bootstrap", "/lip/v1/capabilities"]) {
          expect(await ask(running.url, host, path, apiKey), host).toMatchObject({
            status: 403,
            body: { code: "development_key_local_only", detail: expect.stringContaining("LIP_API_KEY") }
          });
        }
      }
    } finally {
      await running.close();
    }
  });

  it("do not limit the address of a server with its own key", async () => {
    const running = await startReferenceServer(new LoyaltyEngine(makeProgram()), { apiKey: "a-key-made-for-this-server" });
    try {
      expect((await ask(running.url, "rewards.example.test")).status).toBe(200);
    } finally {
      await running.close();
    }
  });

  it("cannot be combined with an address other people use", () => {
    for (const key of PUBLISHED) {
      for (const url of ["https://rewards.example.test", "http://192.168.1.20:3210", "https://127.0.0.1.example.test"]) {
        expect(() => assertPublishedKeyIsLocal(key, url, "LIP_API_KEY"), url).toThrowError(/LIP_API_KEY/);
      }
      for (const url of [undefined, "http://localhost:3210", "http://127.0.0.1:3210", "http://[::1]:3210"]) {
        expect(() => assertPublishedKeyIsLocal(key, url, "LIP_API_KEY"), String(url)).not.toThrow();
      }
    }
    expect(() => assertPublishedKeyIsLocal("a-key-made-for-this-server", "https://rewards.example.test", "LIP_API_KEY")).not.toThrow();
  });

  it("are the Compose default only for the services that work without setup", () => {
    const file = readFileSync(new URL("../../compose.yaml", import.meta.url), "utf8");
    const { services } = parse(file) as {
      services: Record<string, { environment: Record<string, string>; ports?: string[] }>;
    };
    expect(services["cloud"]!.environment["LIP_CLOUD_API_KEY"]).toBe("${LIP_CLOUD_API_KEY:-}");
    for (const name of ["lip", "lip-postgres"]) {
      expect(services[name]!.environment["LIP_API_KEY"]).toContain("lip-local-compose-key-change-me");
      expect(services[name]!.ports!.every((port) => port.startsWith("127.0.0.1:"))).toBe(true);
    }
  });

  it("stop the local server from starting with a public address", async () => {
    const options = { host: "127.0.0.1", port: 0, apiKey: "lip-dev-key" };
    await expect(startMockServer({ ...options, publicUrl: "https://rewards.example.test" })).rejects.toThrowError(/LIP_API_KEY/);
    const running = await startMockServer({ ...options, publicUrl: "http://localhost:3210" });
    await running.close();
  });

  it.each([
    ["packages/server/src/cli.ts", {
      LIP_API_KEY: "lip-local-compose-key-change-me", LIP_PUBLIC_URL: "https://rewards.example.test"
    }, "LIP_API_KEY"],
    ["apps/cloud/src/cli.ts", {
      LIP_CLOUD_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
      LIP_CLOUD_API_KEY: "lip-cloud-dev-key",
      LIP_CLOUD_PUBLIC_BASE_URL: "https://cloud.example.test"
    }, "LIP_CLOUD_API_KEY"]
  ])("stop %s from starting with a public address", async (entry, settings, variable) => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const directory = mkdtempSync(join(tmpdir(), "openregulars-start-"));
    try {
      const child = spawn(process.execPath, ["--import", "tsx", join(root, entry)], {
        cwd: root,
        env: {
          PATH: process.env["PATH"], HOME: directory, PORT: "0",
          LIP_DATABASE_PATH: join(directory, "reference.db"), LIP_UPDATE_CHECK: "false", ...settings
        }
      });
      let output = "";
      child.stderr.on("data", (chunk) => { output += chunk; });
      const timer = setTimeout(() => child.kill(), 8_000);
      const code = await new Promise((resolve) => child.once("exit", resolve));
      clearTimeout(timer);
      expect(code).toBe(1);
      expect(output).toContain(`Set ${variable} to a long random value`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);
});
