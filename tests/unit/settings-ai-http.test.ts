import { afterEach, describe, expect, it } from "vitest";
import { aiSettingsSection, type TelemetryService } from "@loyalty-interchange/server";
import { useFakes } from "./ai-fake-provider.js";
import { AI_KEY, MemoryLedger, localReply } from "./settings-ai-kit.js";
import { API_KEY, json, startSettingsServer, type Cleanups } from "./settings-http-fixtures.js";

const fake = useFakes();

describe("the AI section over the Admin API", () => {
  const cleanups: Cleanups = [];
  const owner = json({ authorization: `Bearer ${API_KEY}` });
  const start = async () => {
    const section = aiSettingsSection({
      storage: { driver: "sqlite", persistent: true },
      telemetry: {} as TelemetryService,
      aiUsage: new MemoryLedger(),
      allowPrivateAiAddresses: true
    })!;
    return startSettingsServer(cleanups, { more: [section] });
  };
  const put = (url: string, body: unknown, headers = owner) => fetch(`${url}/settings/ai`, { method: "PUT", headers, body: JSON.stringify(body) });
  const post = (url: string, action: string, headers = owner) => fetch(`${url}/settings/ai/${action}`, { method: "POST", headers, body: "{}" });

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it("lets a viewer look, without the key's ending, and never start a request to a provider", async () => {
    const server = await fake(localReply());
    const { url, platform } = await start();
    const hosted = { provider: "openai-compatible", address: "https://ai.example.test/v1" };
    const unbound = await put(url, { values: { ...hosted, model: "gemma4" }, secrets: { api_key: AI_KEY } });
    expect(unbound.status).toBe(409);
    expect(await unbound.json()).toMatchObject({ code: "ai_key_unbound" });
    expect((await put(url, { values: { ...hosted, model: "gemma4", key_for: hosted }, secrets: { api_key: AI_KEY } })).status).toBe(200);
    const elsewhere = await put(url, { values: { key_for: { ...hosted, address: "https://other.example.test/v1" } }, secrets: { api_key: AI_KEY } });
    expect(elsewhere.status).toBe(409);
    expect(await elsewhere.json()).toMatchObject({
      code: "ai_key_scope_changed",
      detail: "The API key was not saved, because the service or address on this screen is no longer the one that is saved. Check the server address, then enter the key again."
    });
    expect((await put(url, { values: { provider: "local", address: server.url, model: "gemma4" } })).status).toBe(200);
    const viewer = json({ authorization: `Bearer ${(await platform.access.createApiKey({ name: "viewer key", role: "viewer" }, platform.access.rootPrincipal())).secret}` });

    const seen = await (await fetch(`${url}/settings`, { headers: viewer })).json() as { can_edit: boolean; sections: Record<string, { values: Record<string, unknown>; secrets: unknown }> };
    expect(seen.can_edit).toBe(false);
    expect(seen.sections["ai"]!.values).toMatchObject({ provider: "local", model: "gemma4" });
    expect(JSON.stringify(seen)).not.toContain(AI_KEY);

    for (const action of ["models", "test", "try"]) {
      expect((await post(url, action, viewer)).status, action).toBe(403);
    }
    expect((await put(url, { values: { enabled: true } }, viewer)).status).toBe(403);
    expect(server.requests).toHaveLength(0);

    // A save that changes nothing answers with what is saved, for a screen that fell behind, and asks no provider anything.
    const looked = await put(url, { values: {} });
    expect(looked.status).toBe(200);
    expect(await looked.json()).toMatchObject({ section: { values: { provider: "local", model: "gemma4" } } });
    expect(server.requests).toHaveLength(0);

    expect((await post(url, "test")).status).toBe(200);
    expect(server.requests).toHaveLength(1);
  });

  it("answers a refusal with its own sentence and code, and never with the address", async () => {
    const { url } = await start();
    await put(url, { values: { provider: "openai-compatible" } });

    const address = await put(url, { values: { address: "http://169.254.169.254/latest" } });
    expect(address.status).toBe(422);
    const refused = await address.text();
    expect(JSON.parse(refused)).toMatchObject({ code: "ai_address_not_allowed" });
    expect(refused).not.toContain("169.254");

    const on = await put(url, { values: { enabled: true } });
    expect(on.status).toBe(422);
    expect(await on.json()).toMatchObject({ code: "ai_not_ready", detail: "AI cannot be switched on yet. Add the server address and choose a model first." });

    const models = await post(url, "models");
    expect(models.status).toBe(422);
    expect(await models.json()).toMatchObject({ code: "ai_no_address", detail: "Could not list the models. This AI service needs an address. Add one in Settings." });
  });
});
