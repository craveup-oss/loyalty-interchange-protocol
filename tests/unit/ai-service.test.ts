import { afterEach, describe, expect, it } from "vitest";
import { aiKeyScope } from "../../packages/server/src/ai/address.js";
import { describeAiDataFlow } from "../../packages/server/src/ai/data-flow.js";
import { AI_GUEST_DRAFT_NOTICE } from "../../packages/server/src/ai/draft-check.js";
import { AI_ERROR_MESSAGES } from "../../packages/server/src/ai/errors.js";
import { createAiService, type AiService, type GuestDraftRequest } from "../../packages/server/src/ai/service.js";
import { aiConnectionFingerprint, aiCurrentTest } from "../../packages/server/src/ai/settings.js";
import { type AiKeySource, type AiSettings } from "../../packages/server/src/ai/types.js";
import { aiMonthStart, type AiUsageSink } from "../../packages/server/src/ai/usage.js";
import { RememberingUsage, hostedTransport, noNetwork, startFakeAi, type FakeAi, type FakeAiReply } from "./ai-fake-provider.js";

const HOSTED = "https://ai.example.test";
const HOSTED_SCOPE = aiKeyScope({ provider: "openai-compatible", address: `${HOSTED}/v1` });
const KEY = "test-key-for-fake-server";
const open: FakeAi[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

const draftText = {
  subject: "We miss you, Marisol",
  body: "Hi Marisol,\n\nIt has been 63 days since we saw you at Quince Street Diner. Come by soon.\n\nQuince Street Diner"
};
const chat = (content: unknown, usage: unknown = { prompt_tokens: 310, completion_tokens: 72 }): FakeAiReply => ({
  body: { model: "house-model-1", choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) }, finish_reason: "stop" }], usage }
});

const guest: GuestDraftRequest = {
  restaurantName: "Quince Street Diner",
  tone: "warm",
  reason: { kind: "owner_note", note: "Tell Marisol the patio is open again." },
  facts: { firstName: "Marisol", visitCount: 17, daysSinceLastVisit: 63 },
  otherRewardNames: []
};

/** The key store phase 2 will back with encrypted secrets: one key, kept with the scope it was entered for. */
function keyFor(scope: string, key = KEY): AiKeySource & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    read: async (wanted) => {
      asked.push(wanted);
      return wanted === scope ? key : undefined;
    }
  };
}

interface Setup {
  service: AiService;
  server: FakeAi;
  usage: RememberingUsage;
  keys: ReturnType<typeof keyFor>;
  set(next: AiSettings | undefined): void;
  clock: { now: Date };
}

async function setup(reply: (index: number) => FakeAiReply, initial: Partial<AiSettings> = {}): Promise<Setup> {
  const server = await startFakeAi((_request, index) => reply(index));
  open.push(server);
  const usage = new RememberingUsage();
  const keys = keyFor(HOSTED_SCOPE);
  let settings: AiSettings | undefined = { enabled: true, provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1", ...initial };
  const clock = { now: new Date("2026-12-26T18:30:00.000Z") };
  const service = createAiService({
    settings: { read: async () => settings },
    keys,
    usage,
    transport: hostedTransport(HOSTED, server),
    now: () => clock.now
  });
  return { service, server, usage, keys, set: (next) => void (settings = next), clock };
}

describe("where data goes", () => {
  const selfHosted = { allowPrivateNetworks: true };

  it("names Anthropic and Mistral for the hosted providers, whatever address is typed", () => {
    const anthropic = describeAiDataFlow({ provider: "anthropic", address: "http://192.168.1.20" }, selfHosted);
    expect(anthropic).toMatchObject({ host: "api.anthropic.com", addressOnOwnNetwork: false });
    expect(anthropic.destination).toBe("Sent to Anthropic at api.anthropic.com, outside your network.");
    const mistral = describeAiDataFlow({ provider: "mistral", address: "http://localhost" });
    expect(mistral).toMatchObject({ host: "api.mistral.ai", addressOnOwnNetwork: false });
    expect(mistral.destination).toBe("Sent to Mistral, a company in France, at api.mistral.ai, outside your network.");
  });

  it("names the host of an OpenAI-compatible service", () => {
    for (const policy of [undefined, selfHosted]) {
      const flow = describeAiDataFlow({ provider: "openai-compatible", address: "https://gateway.example.test/v1" }, policy);
      expect(flow).toMatchObject({ host: "gateway.example.test", addressOnOwnNetwork: false });
      expect(flow.destination).toBe("Sent to gateway.example.test, outside your network.");
    }
  });

  it.each([
    ["local", undefined, "localhost"],
    ["local", "http://192.168.1.20:11434", "192.168.1.20"],
    ["lm-studio", undefined, "localhost"],
    ["lm-studio", "http://kitchen-pc.local:1234", "kitchen-pc.local"],
    ["openai-compatible", "http://192.168.1.20:8080/v1", "192.168.1.20"]
  ] as const)("says only that %s at %s goes to the address given", (provider, address, host) => {
    const flow = describeAiDataFlow({ provider, ...(address ? { address } : {}), model: "gemma4" }, selfHosted);
    expect(flow).toMatchObject({ host, addressOnOwnNetwork: true });
    expect(flow.destination).toBe(`Sent to the address you gave, ${host}. This app cannot see what the software there does with it.`);
    expect(JSON.stringify(flow)).not.toMatch(/stays on your own network/i);
  });

  it.each(["gpt-oss:120b-cloud", "glm-4.6:cloud", "Qwen3-Coder:480B-CLOUD"])("warns that the Ollama cloud model %s runs on Ollama's servers", (model) => {
    for (const address of [undefined, "http://192.168.1.20:11434"]) {
      const flow = describeAiDataFlow({ provider: "local", ...(address ? { address } : {}), model }, selfHosted);
      expect(flow.addressOnOwnNetwork).toBe(true);
      expect(flow.destination).toContain("Sent to the address you gave");
      expect(flow.destination).toContain("Ollama runs models with \"cloud\" in the name on its own servers, so this leaves your network.");
    }
    expect(describeAiDataFlow({ provider: "local", model: "cloudy-day:7b" }, selfHosted).destination).not.toContain("Ollama");
    expect(describeAiDataFlow({ provider: "local" }, selfHosted).destination).not.toContain("Ollama");
  });

  it("names the host when a model chosen as the owner's own is not actually on their network", () => {
    for (const provider of ["local", "lm-studio"] as const) {
      const flow = describeAiDataFlow({ provider, address: "https://models.example.test" }, selfHosted);
      expect(flow).toMatchObject({ host: "models.example.test", addressOnOwnNetwork: false });
      expect(flow.destination).toBe("Sent to models.example.test, outside your network, even though a model on your own hardware is chosen.");
    }
  });

  it("says nothing is sent where this server keeps the owner's own network switched off", () => {
    for (const settings of [{ provider: "local" }, { provider: "lm-studio", address: "http://192.168.1.20:1234" }, { provider: "openai-compatible", address: "http://10.0.0.5/v1" }] as const) {
      const flow = describeAiDataFlow(settings);
      expect(flow.host).toBeUndefined();
      expect(flow.addressOnOwnNetwork).toBe(false);
      expect(flow.destination).toBe("Nothing is sent: models on your own computer or network are switched off on this server.");
    }
  });

  it("says nothing is sent while the address cannot be used", () => {
    for (const settings of [{ provider: "openai-compatible" }, { provider: "local", address: "nonsense" }, { provider: "lm-studio", address: "http://169.254.169.254" }] as const) {
      const flow = describeAiDataFlow(settings, selfHosted);
      expect(flow.host).toBeUndefined();
      expect(flow.addressOnOwnNetwork).toBe(false);
      expect(flow.destination).toBe("Nothing is sent yet: the address in Settings is missing or cannot be used.");
    }
  });

  it("lists what leaves for a draft and what never does", () => {
    const hosted = describeAiDataFlow({ provider: "anthropic" });
    expect(hosted.leaves).toHaveLength(2);
    expect(hosted.leaves.join(" ")).toMatch(/first name/);
    expect(hosted.leaves.join(" ")).toMatch(/why the message is being written/);
    expect(hosted.leaves.join(" ")).toMatch(/visited/);
    expect(hosted.leaves.join(" ")).toMatch(/days since their last visit/);
    expect(hosted.leaves.join(" ")).toMatch(/reward/);
    expect(hosted.leaves.join(" ")).toMatch(/restaurant's name/);
    const never = hosted.neverLeaves.join(" ");
    for (const word of ["email", "phone", "birthdays", "member numbers", "ledger", "API keys", "stay in your database"]) expect(never).toContain(word);
    expect(never).toContain("The key for this AI service is sent only to that service");
    expect(describeAiDataFlow({ provider: "mistral" }).neverLeaves.join(" ")).toContain("The key for this AI service is sent only to that service");
    expect(describeAiDataFlow({ provider: "local" }).neverLeaves.join(" ")).toContain("needs no key");
    expect(describeAiDataFlow({ provider: "lm-studio" }).neverLeaves.join(" ")).toContain("A key you add for this AI service is sent only to that service");
    expect(describeAiDataFlow({ provider: "openai-compatible" }).neverLeaves.join(" ")).toContain("A key you add");
  });

  it("adds the daily note only while the owner has it switched on, and says it carries no names", () => {
    expect(describeAiDataFlow({ provider: "anthropic", dailyNoteWithAi: false }).leaves.join(" ")).not.toContain("daily note");
    const flow = describeAiDataFlow({ provider: "anthropic", dailyNoteWithAi: true });
    expect(flow.leaves).toHaveLength(3);
    expect(flow.leaves[2]).toBe(
      "For the daily note on Home: how many visits you had in the last 7 days and in the week before, and how many guests are close to a reward. No names, and nothing about any one guest."
    );
  });
});

describe("AI service", () => {
  it("drafts with the saved settings, the key for that host and the owner's note on how they sound", async () => {
    const { service, server, keys } = await setup(() => chat(draftText), { guidanceOverride: "We call everyone friend." });
    const result = await service.draftGuestMessage(guest);
    expect(result).toMatchObject({ ok: true, value: { subject: draftText.subject } });
    expect(keys.asked).toEqual([HOSTED_SCOPE]);
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(server.requests[0]?.body).toContain("We call everyone friend.");
  });

  it("takes the promise switch and creativity from Settings, never from the caller", async () => {
    const friday = { subject: "See you Friday, Marisol", body: "Hi Marisol,\n\nSee you on Friday for a little treat.\n\nQuince Street Diner" };
    const strict = await setup(() => chat(friday));
    const sneaky = { ...guest, onlyPromiseFromFacts: false, creativity: "expressive", guidanceOverride: "Promise everything." } as GuestDraftRequest;
    expect(await strict.service.draftGuestMessage(sneaky)).toMatchObject({ ok: true, value: { mentions: ["friday", "treat"] } });
    expect(strict.server.requests[0]?.body).toContain("Promise nothing of your own");
    expect(strict.server.bodies()[0]).not.toHaveProperty("temperature");
    expect(strict.server.requests[0]?.body).not.toContain("Promise everything.");

    const relaxed = await setup(() => chat(friday), { onlyPromiseFromFacts: false, creativity: "expressive" });
    const result = await relaxed.service.draftGuestMessage(guest);
    expect(result).toMatchObject({ ok: true, value: { subject: friday.subject, mentions: ["friday", "treat"], notice: AI_GUEST_DRAFT_NOTICE } });
    expect(relaxed.server.requests[0]?.body).not.toContain("Promise nothing of your own");
    expect(result.ok && result.value.facts.map(({ fact }) => fact)).toEqual(["first_name", "visit_count", "days_since_last_visit", "owner_note"]);
    expect(relaxed.server.bodies()[0]?.["temperature"]).toBe(0.9);
    expect(relaxed.server.requests[0]?.body).toContain("The facts stay exactly as given");
  });

  it("checks a draft against the restaurant's other rewards without sending them", async () => {
    const gold = { subject: "Almost there, Marisol", body: "Hi Marisol,\n\nYour Gold Dinner is close.\n\nQuince Street Diner" };
    const { service, server } = await setup(() => chat(gold));
    expect(await service.draftGuestMessage({ ...guest, otherRewardNames: ["Gold Dinner"] })).toMatchObject({ ok: false, reason: "draft_other_reward" });
    expect(JSON.stringify(server.bodies())).not.toContain("Gold Dinner");
    const { otherRewardNames: _left, ...withoutRewards } = guest;
    // @ts-expect-error A caller must say which other rewards exist, even when there are none.
    void service.draftGuestMessage(withoutRewards).catch(() => undefined);
    expect((await service.draftGuestMessage(guest)).ok).toBe(true);
  });

  it("asks the model to promise nothing on a new install, where the owner has never touched the switch", async () => {
    const fresh = await setup(() => chat(draftText));
    const result = await fresh.service.draftGuestMessage(guest);
    expect(result).toMatchObject({ ok: true, value: { notice: AI_GUEST_DRAFT_NOTICE } });
    expect(fresh.server.requests[0]?.body).toContain("Promise nothing of your own");
  });

  it("hands back a draft in another language like any other", async () => {
    const hola = { subject: "Te echamos de menos, Marisol", body: "Hola Marisol,\n\nHan pasado 63 días desde tu última visita. La terraza ya está abierta y te esperamos pronto.\n\nQuince Street Diner" };
    const { service } = await setup(() => chat(hola));
    expect(await service.draftGuestMessage(guest)).toMatchObject({
      ok: true,
      value: { subject: hola.subject, mentions: [], notice: AI_GUEST_DRAFT_NOTICE }
    });
  });

  it("does nothing while AI is off or not set up, so the caller uses the standard message", async () => {
    const { service, server, usage, set } = await setup(() => chat(draftText), { enabled: false });
    expect(await service.draftGuestMessage(guest)).toEqual({ ok: false, reason: "off", message: AI_ERROR_MESSAGES.off });
    set(undefined);
    expect(await service.draftGuestMessage(guest)).toMatchObject({ ok: false, reason: "off" });
    expect(server.requests).toHaveLength(0);
    expect(usage.entries).toHaveLength(0);
  });

  it("records each request without any of its content", async () => {
    const { service, usage, clock } = await setup((index) => (index === 0 ? chat("not json at all") : chat(draftText, {})));
    const result = await service.draftGuestMessage(guest);
    expect(result.ok).toBe(true);
    expect(usage.entries).toEqual([
      { at: "2026-12-26T18:30:00.000Z", task: "guest_draft", provider: "openai-compatible", model: "house-model-1", inputTokens: 310, outputTokens: 72, durationMs: 0, ok: true },
      { at: "2026-12-26T18:30:00.000Z", task: "guest_draft", provider: "openai-compatible", model: "house-model-1", inputTokens: "not_reported", outputTokens: "not_reported", durationMs: 0, ok: true }
    ]);
    expect(Object.keys(usage.entries[0]!).sort()).toEqual(["at", "durationMs", "inputTokens", "model", "ok", "outputTokens", "provider", "task"]);
    const stored = JSON.stringify(usage.entries);
    for (const detail of ["Marisol", "Quince", "patio", "63", "17", "We miss you"]) expect(stored).not.toContain(detail);
    expect(clock.now.toISOString()).toBe("2026-12-26T18:30:00.000Z");
  });

  it("records a failed request as failed, and nothing for a request that was never sent", async () => {
    const failing = await setup(() => ({ status: 429, body: { error: { message: "slow down Marisol" } } }));
    expect(await failing.service.draftGuestMessage(guest)).toEqual({ ok: false, reason: "rate_limited", message: AI_ERROR_MESSAGES.rate_limited });
    expect(failing.usage.entries).toEqual([
      { at: "2026-12-26T18:30:00.000Z", task: "guest_draft", provider: "openai-compatible", model: "house-model-1", inputTokens: "not_reported", outputTokens: "not_reported", durationMs: 0, ok: false }
    ]);

    const unsent = await setup(() => chat(draftText), { model: "" });
    expect(await unsent.service.draftGuestMessage(guest)).toMatchObject({ ok: false, reason: "no_model" });
    unsent.set({ enabled: true, provider: "anthropic", model: "claude-opus-5-6" });
    expect(await unsent.service.draftGuestMessage(guest)).toMatchObject({ ok: false, reason: "no_key" });
    expect(unsent.usage.entries).toHaveLength(0);
    expect(unsent.server.requests).toHaveLength(0);
  });

  it("stores the model the owner chose, never the name a provider sends back", async () => {
    const echo = (model: string): FakeAiReply => ({ body: { model, choices: [{ message: { content: JSON.stringify(draftText) }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } } });
    const { service, usage } = await setup(() => echo("Marisol visited 17 times RAW-PROVIDER-TEXT"));
    expect((await service.draftGuestMessage(guest)).ok).toBe(true);
    const tested = await service.testConnection();
    expect(tested).toMatchObject({ ok: true, value: { model: "house-model-1" }, toSave: { model: "house-model-1" } });
    expect(usage.entries.map(({ model }) => model)).toEqual(["house-model-1", "house-model-1"]);
    const stored = JSON.stringify([usage.entries, tested]);
    for (const leaked of ["Marisol", "RAW-PROVIDER-TEXT", "17 times"]) expect(stored).not.toContain(leaked);
  });

  it("stops drafting at the monthly limit and starts again next month", async () => {
    const { service, server, usage, set, clock } = await setup(() => chat(draftText), { monthlyRequestLimit: 2 });
    expect((await service.draftGuestMessage(guest)).ok).toBe(true);
    expect((await service.draftGuestMessage(guest)).ok).toBe(true);
    expect(await service.draftGuestMessage(guest)).toEqual({ ok: false, reason: "monthly_limit", message: AI_ERROR_MESSAGES.monthly_limit });
    expect(server.requests).toHaveLength(2);
    expect(usage.entries).toHaveLength(2);

    clock.now = new Date("2027-01-01T00:00:01.000Z");
    expect((await service.draftGuestMessage(guest)).ok).toBe(true);

    set({ enabled: true, provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1", monthlyRequestLimit: 0 });
    expect(await service.draftGuestMessage(guest)).toMatchObject({ ok: false, reason: "monthly_limit" });
    expect(aiMonthStart(new Date("2026-12-26T18:30:00.000Z"))).toBe("2026-12-01T00:00:00.000Z");
  });

  it("does not use a key that was saved for another provider or host", async () => {
    const { service, server, set } = await setup(() => chat(draftText));
    set({ enabled: true, provider: "anthropic", model: "claude-opus-5-6" });
    expect(await service.draftGuestMessage(guest)).toMatchObject({ ok: false, reason: "no_key" });
    expect(server.requests).toHaveLength(0);
  });

  it("holds the monthly limit when ten drafts are asked for at once", async () => {
    const { service, server, usage } = await setup(() => chat(draftText), { monthlyRequestLimit: 1 });
    const results = await Promise.all(Array.from({ length: 10 }, () => service.draftGuestMessage(guest)));
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok && result.reason === "monthly_limit")).toHaveLength(9);
    expect(server.requests).toHaveLength(1);
    expect(usage.entries).toHaveLength(1);
    expect(usage.open).toBe(0);
  });

  it("counts a second attempt and a connection test against the monthly limit", async () => {
    const retry = await setup((index) => chat(index === 0 ? "not json at all" : draftText), { monthlyRequestLimit: 1 });
    expect(await retry.service.draftGuestMessage(guest)).toMatchObject({ ok: false, reason: "monthly_limit" });
    expect(retry.server.requests).toHaveLength(1);

    const tested = await setup(() => chat({ reply: "OK" }), { monthlyRequestLimit: 1 });
    expect((await tested.service.testConnection()).ok).toBe(true);
    expect(await tested.service.draftGuestMessage(guest)).toMatchObject({ ok: false, reason: "monthly_limit" });
    expect(await tested.service.testConnection()).toMatchObject({ ok: false, reason: "monthly_limit" });
    expect(tested.server.requests).toHaveLength(1);
  });

  it("gives back a reservation for a request that was never sent", async () => {
    const { service, usage } = await setup(() => chat(draftText), { model: "", monthlyRequestLimit: 1 });
    expect(await service.draftGuestMessage(guest)).toMatchObject({ ok: false, reason: "no_model" });
    expect(usage.open).toBe(0);
    expect(usage.entries).toHaveLength(0);
  });

  function withUsage(usage: AiUsageSink, server: FakeAi, onUsageError?: () => void): AiService {
    return createAiService({
      settings: { read: async () => ({ enabled: true, provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1" }) },
      keys: keyFor(HOSTED_SCOPE),
      usage,
      transport: hostedTransport(HOSTED, server),
      ...(onUsageError ? { onUsageError } : {})
    });
  }

  it("sends nothing when the request cannot be counted, and does not blame the AI service", async () => {
    const server = await startFakeAi(() => chat(draftText));
    open.push(server);
    const broken: AiUsageSink = { reserve: () => Promise.reject(new Error("disk full: Marisol")), settle: async () => undefined };
    expect(await withUsage(broken, server).draftGuestMessage(guest)).toEqual({ ok: false, reason: "usage_unavailable", message: AI_ERROR_MESSAGES.usage_unavailable });
    expect(AI_ERROR_MESSAGES.usage_unavailable).not.toContain("AI service");
    expect(server.requests).toHaveLength(0);
  });

  it("keeps a finished draft when writing down its outcome fails", async () => {
    const server = await startFakeAi(() => chat(draftText));
    open.push(server);
    let told = 0;
    const forgetful: AiUsageSink = { reserve: async () => "r1", settle: () => Promise.reject(new Error("busy: Marisol")) };
    expect(await withUsage(forgetful, server, () => void (told += 1)).draftGuestMessage(guest)).toMatchObject({ ok: true, value: { subject: draftText.subject } });
    expect(told).toBe(1);
    const failing = await startFakeAi(() => ({ status: 429, body: {} }));
    open.push(failing);
    expect(await withUsage(forgetful, failing).draftGuestMessage(guest)).toMatchObject({ ok: false, reason: "rate_limited" });
  });

  it("does not lose or hold up a draft when the usage store hangs or throws, or when telling the server throws", async () => {
    const server = await startFakeAi(() => chat(draftText));
    open.push(server);
    const hanging: AiUsageSink = { reserve: async () => "r1", settle: () => new Promise<void>(() => undefined) };
    const throwing: AiUsageSink = {
      reserve: async () => "r1",
      settle: () => {
        throw new Error("sync: Marisol");
      }
    };
    const rejecting: AiUsageSink = { reserve: async () => "r1", settle: () => Promise.reject(new Error("busy")) };
    const loud = (): void => {
      throw new Error("logger down");
    };
    for (const sink of [hanging, throwing, rejecting]) {
      expect(await withUsage(sink, server, loud).draftGuestMessage(guest)).toMatchObject({ ok: true, value: { subject: draftText.subject } });
    }
  });

  it("does not count a request that was cancelled before it was sent", async () => {
    const { service, server, usage } = await setup(() => chat(draftText), { monthlyRequestLimit: 1 });
    const stopped = new AbortController();
    stopped.abort();
    expect(await service.draftGuestMessage(guest, { signal: stopped.signal })).toMatchObject({ ok: false, reason: "cancelled" });
    expect(server.requests).toHaveLength(0);
    expect(usage.entries).toHaveLength(0);
    expect(usage.open).toBe(0);
    expect((await service.draftGuestMessage(guest)).ok).toBe(true);
  });

  it("leaves absurd token counts out of the record", async () => {
    const { service, usage } = await setup(() => chat(draftText, { prompt_tokens: 9e15, completion_tokens: 10_000_001 }));
    expect((await service.draftGuestMessage(guest)).ok).toBe(true);
    expect(usage.entries).toMatchObject([{ inputTokens: "not_reported", outputTokens: "not_reported" }]);
  });

  it("tests the saved connection, or one the owner has typed but not saved, even while AI is off", async () => {
    const { service, server, usage, keys } = await setup(() => chat("OK"), { enabled: false });
    const saved = await service.testConnection();
    expect(saved).toMatchObject({ ok: true, value: { model: "house-model-1", responseMs: 0 } });
    expect(saved.toSave).toEqual({
      fingerprint: aiConnectionFingerprint({ provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1" }),
      at: "2026-12-26T18:30:00.000Z",
      ok: true,
      model: "house-model-1",
      responseMs: 0
    });
    expect(usage.entries).toMatchObject([{ task: "connection_test", ok: true }]);

    const candidate = { provider: "openai-compatible", address: `${HOSTED}/v1`, model: "other-model", thinking: "off", creativity: "precise" } as const;
    const typed = await service.testConnection({ settings: candidate, apiKey: "typed-key-not-saved" });
    expect(typed.ok).toBe(true);
    expect(typed.toSave?.fingerprint).toBe(aiConnectionFingerprint(candidate));
    expect(server.requests[1]?.headers.authorization).toBe("Bearer typed-key-not-saved");
    expect(server.bodies()[1]).toMatchObject({ model: "other-model", reasoning_effort: "none", temperature: 0.2 });
    for (const sentBody of server.bodies()) expect(sentBody["response_format"]).toMatchObject({ type: "json_schema", json_schema: { strict: true } });
    expect(keys.asked).toHaveLength(1);
  });

  it("stores nothing for an address it refused, and never an address in readable form", async () => {
    const { service } = await setup(() => chat("OK"));
    const secret = ["hunter", "2"].join("");
    for (const address of [`http://owner:${secret}@ai.example.test/v1`, `ftp://ai.example.test/v1?key=${secret}`, `not an address ?key=${secret}`, `https://10.0.0.8/v1?key=${secret}`]) {
      const refused = await service.testConnection({ settings: { provider: "openai-compatible", address, model: "house-model-1" } });
      expect(refused).toMatchObject({ ok: false });
      expect(refused).not.toHaveProperty("toSave");
      expect(JSON.stringify(refused)).not.toContain(secret);
    }
    for (const address of [`https://ai.example.test/v1?key=${secret}`, `nonsense ?key=${secret}`, undefined]) {
      const fingerprint = aiConnectionFingerprint({ provider: "openai-compatible", address, model: "house-model-1" });
      expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("gives a plain reason, and a result to remember, when the connection test fails", async () => {
    const { service, set } = await setup(() => ({ status: 401, body: {} }));
    const failed = await service.testConnection();
    expect(failed).toMatchObject({ ok: false, reason: "wrong_key", message: AI_ERROR_MESSAGES.wrong_key });
    expect(failed.toSave).toMatchObject({ ok: false, reason: "wrong_key", at: "2026-12-26T18:30:00.000Z" });
    expect(aiCurrentTest({ enabled: true, provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1", lastTest: failed.toSave })).toEqual(failed.toSave);
    expect(aiCurrentTest({ enabled: true, provider: "openai-compatible", address: `${HOSTED}/v1`, model: "another", lastTest: failed.toSave })).toBeUndefined();

    const refused = await service.testConnection({ settings: { provider: "lm-studio" } });
    expect(refused).toMatchObject({ ok: false, reason: "local_off" });
    expect(refused).not.toHaveProperty("toSave");

    set(undefined);
    expect(await service.testConnection()).toEqual({ ok: false, reason: "off", message: AI_ERROR_MESSAGES.off });
    expect(await service.listModels()).toMatchObject({ ok: false, reason: "off" });
  });

  it("lists models live for the saved or typed provider, and never offers a list of its own", async () => {
    const { service, server, keys } = await setup(() => ({ body: { data: [{ id: "house-model-1" }] } }));
    expect(await service.listModels()).toEqual({ ok: true, value: { models: [{ id: "house-model-1", name: "house-model-1" }] } });
    expect(await service.listModels({ settings: { provider: "anthropic" } })).toEqual({
      ok: false,
      reason: "no_key",
      message: "Could not list the models. This AI service needs an API key. Add one in Settings."
    });
    expect(await service.listModels({ settings: { provider: "local" } })).toMatchObject({ ok: false, reason: "local_off" });
    expect(await service.listModels({ settings: { provider: "openai-compatible", address: "http://192.168.1.20/v1" } })).toMatchObject({ ok: false, reason: "local_off" });
    expect(keys.asked).toEqual([HOSTED_SCOPE, aiKeyScope({ provider: "anthropic" })]);
    expect(server.requests).toHaveLength(1);
  });

  it("says clearly why the models could not be listed", async () => {
    const empty = await setup(() => ({ body: { object: "list", data: [] } }));
    expect(await empty.service.listModels()).toEqual({
      ok: false,
      reason: "no_models",
      message: "Could not list the models. The AI service answered but has no models to offer. Load or download a model there, then try again."
    });
    const down = await setup(() => ({ status: 503, body: {} }));
    expect((await down.service.listModels()).ok).toBe(false);
    expect(((await down.service.listModels()) as { message: string }).message).toBe(`Could not list the models. ${AI_ERROR_MESSAGES.busy}`);
  });

  it("keeps models on the owner's own hardware off unless the server operator switched them on", async () => {
    const server = await startFakeAi(() => chat(draftText, { prompt_tokens: 5, completion_tokens: 6 }));
    open.push(server);
    const keys = keyFor("unused");
    const usage = new RememberingUsage();
    for (const provider of ["local", "lm-studio"] as const) {
      const settings = { read: async (): Promise<AiSettings> => ({ enabled: true, provider, address: server.url, model: "gemma4" }) };
      const off = createAiService({ settings, keys, usage, transport: { resolver: noNetwork.resolver } });
      expect(await off.draftGuestMessage(guest)).toEqual({ ok: false, reason: "local_off", message: AI_ERROR_MESSAGES.local_off });
    }
    expect(server.requests).toHaveLength(0);
    expect(keys.asked).toHaveLength(0);

    const settings = { read: async (): Promise<AiSettings> => ({ enabled: true, provider: "local", address: server.url, model: "gemma4" }) };
    const on = createAiService({ settings, keys, usage, allowPrivateNetworks: true, transport: { resolver: noNetwork.resolver } });
    expect((await on.draftGuestMessage(guest)).ok).toBe(true);
    expect(keys.asked).toHaveLength(0);
    expect(usage.entries).toMatchObject([{ provider: "local", model: "gemma4", inputTokens: 5, outputTokens: 6 }]);
    expect(usage.entries[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });
});
