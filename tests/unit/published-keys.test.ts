import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { startMockServer } from "@loyalty-interchange/cli";
import { LoyaltyEngine } from "@loyalty-interchange/reference";
import { assertPublishedKeyIsLocal, assertStrongApiKey, startReferenceServer } from "@loyalty-interchange/server";
import { makeProgram } from "../fixtures.js";

const COMPOSE_KEY = "lip-local-compose-key-change-me";
const PUBLISHED = [
  "lip-dev-key", COMPOSE_KEY, "lip-cloud-dev-key", "local-dev-key", "replace-with-a-secret",
  "replace-with-a-long-local-key", "replace-with-at-least-16-characters", "PASTE-YOUR-KEY-HERE", "YOUR_KEY"
];
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

function ask(url: string, host: string, path = "/health", key?: string, extra: Record<string, string> = {}) {
  const { hostname, port } = new URL(url);
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const sent = request({
      hostname, port, path, setHost: false, headers: { host, ...extra, ...(key ? { authorization: `Bearer ${key}` } : {}) }
    }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(text) as Record<string, unknown> }));
    });
    sent.on("error", reject);
    sent.end();
  });
}

/** Runs an entry point until it exits, or until it prints what is awaited. */
async function start(entry: string, settings: Record<string, string>, until?: RegExp) {
  const directory = mkdtempSync(join(tmpdir(), "openregulars-start-"));
  try {
    const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, entry)], {
      cwd: ROOT,
      env: {
        PATH: process.env["PATH"], HOME: directory, PORT: "0",
        LIP_DATABASE_PATH: join(directory, "reference.db"), LIP_UPDATE_CHECK: "false", ...settings
      }
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        output += chunk;
        if (until?.test(output)) child.kill();
      });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
    const code = await new Promise((resolve) => child.once("close", resolve));
    clearTimeout(timer);
    return { code, output };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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
      for (const name of ["Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Real-IP"]) {
        expect(await ask(running.url, "localhost:3210", "/health", apiKey, { [name]: "203.0.113.7" }), name)
          .toMatchObject({ status: 403, body: { code: "development_key_local_only" } });
      }
    } finally {
      await running.close();
    }
  });

  it.each(PUBLISHED)("do not start a server that other computers can reach with %s", async (apiKey) => {
    const engine = new LoyaltyEngine(makeProgram());
    for (const host of ["0.0.0.0", "::"]) {
      await expect(startReferenceServer(engine, { apiKey, host })).rejects.toThrowError(/Set LIP_API_KEY to a long random value/);
    }
    expect(() => assertStrongApiKey(apiKey)).toThrowError(/Set LIP_API_KEY to a long random value/);

    const inCompose = startReferenceServer(engine, { apiKey, host: "0.0.0.0", publishedOnLoopback: true });
    if (apiKey !== COMPOSE_KEY) {
      await expect(inCompose).rejects.toThrowError(/Set LIP_API_KEY to a long random value/);
      return;
    }
    const running = await inCompose;
    const { port } = new URL(running.url);
    expect((await ask(`http://127.0.0.1:${port}`, "127.0.0.1:3210")).status).toBe(200);
    expect((await ask(`http://127.0.0.1:${port}`, "lip:3210")).status).toBe(403);
    await running.close();
  });

  it("are the only keys the Compose setting changes anything for", () => {
    expect(() => assertStrongApiKey("only-15-chars-x", { publishedOnLoopback: true })).toThrowError(/at least 16/);
    expect(() => assertStrongApiKey(COMPOSE_KEY, { publishedOnLoopback: true })).not.toThrow();
  });

  it("do not limit the address of a server with its own key", async () => {
    const running = await startReferenceServer(new LoyaltyEngine(makeProgram()), { apiKey: "a-key-made-for-this-server" });
    try {
      expect((await ask(running.url, "rewards.example.test", "/health", undefined, { "X-Forwarded-For": "203.0.113.7" })).status).toBe(200);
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
      expect(services[name]!.environment["LIP_API_KEY"]).toBe(`\${LIP_API_KEY:-${COMPOSE_KEY}}`);
      expect(services[name]!.environment["LIP_PUBLISHED_ON_LOOPBACK"]).toBe("true");
      expect(services[name]!.ports!.every((port) => port.startsWith("127.0.0.1:"))).toBe(true);
    }
  });

  it("include every literal key in the documentation, examples and Compose file", () => {
    const files = ["docs", "docs-site", "skills", "examples"].flatMap((directory) =>
      readdirSync(join(ROOT, directory), { recursive: true, encoding: "utf8" })
        .filter((name) => /\.(mdx?|ts|js|json|ya?ml)$/.test(name) && !/superpowers|node_modules/.test(name))
        .map((name) => join(directory, name)));
    const patterns = [
      /\bLIP_(?:CLOUD_)?API_KEY"?[ \t]*[=:][ \t]*["']?([^\s"'`\\,]+)/g,
      /\$\{LIP_(?:CLOUD_)?API_KEY:-([^}]+)\}/g,
      /LIP_API_KEY \?\? "([^"]+)"/g,
      /--api-key[ =]["']?([^\s"'`\\]+)/g,
      /Authorization: Bearer ([^\s"'`]+)/gi,
      /\bapi_?key"?: "([^"]+)"/gi
    ];
    const notLiteral = /^(\$|<|process\.env|lip_[so]k_)/;
    const found = new Set([
      ...files, "README.md", "AGENTS.md", "MIGRATION.md", "llms.txt", "llms-full.txt", "compose.yaml", ".env.example"
    ].flatMap((name) => {
      const text = readFileSync(join(ROOT, name), "utf8");
      return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1]!));
    }).filter((value) => !notLiteral.test(value)));
    expect(found).toContain("lip-dev-key");
    expect(found).toContain(COMPOSE_KEY);
    for (const key of found) {
      expect(() => assertPublishedKeyIsLocal(key, "https://rewards.example.test", "LIP_API_KEY"), key).toThrowError(/LIP_API_KEY/);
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
      LIP_API_KEY: COMPOSE_KEY, LIP_PUBLIC_URL: "https://rewards.example.test"
    }, "LIP_API_KEY"],
    ["packages/server/src/cli.ts", {
      HOST: "0.0.0.0", LIP_PUBLISHED_ON_LOOPBACK: "true",
      LIP_API_KEY: COMPOSE_KEY, LIP_PUBLIC_URL: "https://rewards.example.test"
    }, "LIP_API_KEY"],
    ["packages/server/src/cli.ts", { HOST: "0.0.0.0", LIP_API_KEY: COMPOSE_KEY }, "LIP_API_KEY"],
    ["packages/server/src/cli.ts", {
      LIP_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", LIP_API_KEY: COMPOSE_KEY
    }, "LIP_API_KEY"],
    ["apps/cloud/src/cli.ts", {
      LIP_CLOUD_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", LIP_CLOUD_API_KEY: "lip-cloud-dev-key"
    }, "LIP_CLOUD_API_KEY"],
    ["apps/cloud/src/cli.ts", {
      LIP_CLOUD_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
      LIP_CLOUD_API_KEY: "lip-cloud-dev-key",
      LIP_CLOUD_HOST: "127.0.0.1",
      LIP_CLOUD_PUBLIC_BASE_URL: "https://cloud.example.test"
    }, "LIP_CLOUD_API_KEY"]
  ])("stop %s from starting where others can reach it: %j", async (entry, settings, variable) => {
    const { code, output } = await start(entry, settings);
    expect(code).toBe(1);
    expect(output).toContain(`Set ${variable} to a long random value`);
  }, 15_000);

  it.each([
    [{ LIP_PUBLISHED_ON_LOOPBACK: "true" }],
    [{ LIP_PUBLISHED_ON_LOOPBACK: "true", LIP_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" }]
  ])("let the Compose service start: %j", async (settings) => {
    const { output } = await start("packages/server/src/cli.ts", {
      HOST: "0.0.0.0", LIP_API_KEY: COMPOSE_KEY, ...settings
    }, /\[ready\]|ECONNREFUSED/);
    expect(output).toMatch("LIP_DATABASE_URL" in settings ? /ECONNREFUSED/ : /\[ready\]/);
  }, 15_000);
});
