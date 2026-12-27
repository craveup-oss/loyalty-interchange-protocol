import { afterEach, describe, expect, it } from "vitest";
import {
  AI_ERROR_MESSAGES,
  aiMonthStart,
  createAiService,
  describeAiDataFlow,
  type AiKeySource,
  type AiService,
  type AiSettings,
  type AiUsageEntry,
  type AiUsageSink,
  type GuestDraftInput
} from "@loyalty-interchange/server";
import { hostedTransport, noNetwork, startFakeAi, type FakeAi, type FakeAiReply } from "./ai-fake-provider.js";

const HOSTED = "https://ai.example.test";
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

const guest: Omit<GuestDraftInput, "guidanceOverride"> = {
  restaurantName: "Quince Street Diner",
  tone: "warm",
  reason: { kind: "owner_note", note: "Tell Marisol the patio is open again." },
  facts: { firstName: "Marisol", visitCount: 17, daysSinceLastVisit: 63 }
};

/** The usage sink phase 2 will back with storage. Here it only remembers what it was given. */
class RememberingUsage implements AiUsageSink {
  public readonly entries: AiUsageEntry[] = [];
  public async record(entry: AiUsageEntry): Promise<void> {
    this.entries.push(entry);
  }
  public async countSince(since: string): Promise<number> {
    return this.entries.filter(({ at }) => at >= since).length;
  }
}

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
  const keys = keyFor("openai-compatible|https://ai.example.test");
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
  it("names Anthropic for the hosted provider, whatever address is typed", () => {
    const flow = describeAiDataFlow({ provider: "anthropic", address: "http://192.168.1.20" });
    expect(flow).toMatchObject({ host: "api.anthropic.com", staysOnOwnNetwork: false });
    expect(flow.destination).toBe("Sent to Anthropic at api.anthropic.com, outside your network.");
  });

  it("names the host of an OpenAI-compatible service", () => {
    const flow = describeAiDataFlow({ provider: "openai-compatible", address: "https://gateway.example.test/v1" });
    expect(flow).toMatchObject({ host: "gateway.example.test", staysOnOwnNetwork: false });
    expect(flow.destination).toBe("Sent to gateway.example.test, outside your network.");
  });

  it.each([
    [undefined, "localhost"],
    ["http://192.168.1.20:11434", "192.168.1.20"],
    ["http://kitchen-pc.local:11434", "kitchen-pc.local"]
  ])("says a local model at %s stays on the owner's network", (address, host) => {
    const flow = describeAiDataFlow({ provider: "local", ...(address ? { address } : {}) });
    expect(flow).toMatchObject({ host, staysOnOwnNetwork: true });
    expect(flow.destination).toBe(`This stays on your own network. Drafts are written by the model at ${host}.`);
  });

  it("names the host when the local model is not actually local", () => {
    const flow = describeAiDataFlow({ provider: "local", address: "https://ollama.example.test" });
    expect(flow).toMatchObject({ host: "ollama.example.test", staysOnOwnNetwork: false });
    expect(flow.destination).toBe("Sent to ollama.example.test, outside your network, even though the local model is chosen.");
  });

  it("says nothing is sent while the address cannot be used", () => {
    for (const settings of [{ provider: "openai-compatible" }, { provider: "openai-compatible", address: "http://10.0.0.5/v1" }, { provider: "local", address: "nonsense" }] as const) {
      const flow = describeAiDataFlow(settings);
      expect(flow.host).toBeUndefined();
      expect(flow.staysOnOwnNetwork).toBe(false);
      expect(flow.destination).toBe("Nothing is sent yet: the address in Settings is missing or cannot be used.");
    }
  });

  it("lists what leaves for a draft and what never does", () => {
    const hosted = describeAiDataFlow({ provider: "anthropic" });
    expect(hosted.leaves.join(" ")).toMatch(/first name/);
    expect(hosted.leaves.join(" ")).toMatch(/visited/);
    expect(hosted.leaves.join(" ")).toMatch(/days since their last visit/);
    expect(hosted.leaves.join(" ")).toMatch(/reward/);
    expect(hosted.leaves.join(" ")).toMatch(/restaurant's name/);
    const never = hosted.neverLeaves.join(" ");
    for (const word of ["email", "phone", "birthdays", "member numbers", "ledger", "API keys"]) expect(never).toContain(word);
    expect(never).toContain("only to that service");
    expect(describeAiDataFlow({ provider: "local" }).neverLeaves.join(" ")).toContain("needs no key");
  });
});

describe("AI service", () => {
  it("drafts with the saved settings, the key for that host and the owner's note on how they sound", async () => {
    const { service, server, keys } = await setup(() => chat(draftText), { guidanceOverride: "We call everyone friend." });
    const result = await service.draftGuestMessage(guest);
    expect(result).toMatchObject({ ok: true, value: { subject: draftText.subject } });
    expect(keys.asked).toEqual(["openai-compatible|https://ai.example.test"]);
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(server.requests[0]?.body).toContain("We call everyone friend.");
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

  it("fails rather than draft without being able to record the request", async () => {
    const server = await startFakeAi(() => chat(draftText));
    open.push(server);
    const service = createAiService({
      settings: { read: async () => ({ enabled: true, provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1" }) },
      keys: keyFor("openai-compatible|https://ai.example.test"),
      usage: {
        record: async () => {
          throw new Error("disk full: Marisol");
        },
        countSince: async () => 0
      },
      transport: hostedTransport(HOSTED, server)
    });
    expect(await service.draftGuestMessage(guest)).toEqual({ ok: false, reason: "service_error", message: AI_ERROR_MESSAGES.service_error });
  });

  it("writes one usage record per request even when the first write fails", async () => {
    const server = await startFakeAi(() => chat(draftText));
    open.push(server);
    const attempts: AiUsageEntry[] = [];
    const service = createAiService({
      settings: { read: async () => ({ enabled: true, provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1" }) },
      keys: keyFor("openai-compatible|https://ai.example.test"),
      usage: {
        record: async (entry) => {
          attempts.push(entry);
          if (attempts.length === 1) throw new Error("busy");
        },
        countSince: async () => 0
      },
      transport: hostedTransport(HOSTED, server)
    });
    expect(await service.draftGuestMessage(guest)).toMatchObject({ ok: false, reason: "service_error" });
    expect(attempts).toHaveLength(1);
    expect(server.requests).toHaveLength(1);
  });

  it("tests the saved connection, or one the owner has typed but not saved, even while AI is off", async () => {
    const { service, server, usage, keys } = await setup(() => chat("OK"), { enabled: false });
    expect(await service.testConnection()).toEqual({ ok: true, value: { model: "house-model-1", responseMs: 0 } });
    expect(usage.entries).toMatchObject([{ task: "connection_test", ok: true }]);

    const typed = await service.testConnection({ settings: { provider: "openai-compatible", address: `${HOSTED}/v1`, model: "other-model" }, apiKey: "typed-key-not-saved" });
    expect(typed.ok).toBe(true);
    expect(server.requests[1]?.headers.authorization).toBe("Bearer typed-key-not-saved");
    expect(server.bodies()[1]?.["model"]).toBe("other-model");
    expect(keys.asked).toHaveLength(1);
  });

  it("gives a plain reason when the connection test fails or nothing is set up", async () => {
    const { service, set } = await setup(() => ({ status: 401, body: {} }));
    expect(await service.testConnection()).toEqual({ ok: false, reason: "wrong_key", message: AI_ERROR_MESSAGES.wrong_key });
    set(undefined);
    expect(await service.testConnection()).toMatchObject({ ok: false, reason: "off" });
    expect(await service.listModels()).toMatchObject({ ok: false, reason: "off" });
  });

  it("lists models for the saved or typed provider", async () => {
    const { service } = await setup(() => ({ body: { data: [{ id: "house-model-1" }] } }));
    expect(await service.listModels()).toEqual({ ok: true, value: { source: "live", models: [{ id: "house-model-1", name: "house-model-1" }] } });
    const builtIn = await service.listModels({ settings: { provider: "anthropic" } });
    expect(builtIn).toMatchObject({ ok: true, value: { source: "built_in" } });
  });

  it("keeps local models off unless the server operator switched them on", async () => {
    const server = await startFakeAi(() => ({ body: { model: "gemma4", message: { content: JSON.stringify(draftText) }, done_reason: "stop", prompt_eval_count: 5, eval_count: 6 } }));
    open.push(server);
    const settings = { read: async (): Promise<AiSettings> => ({ enabled: true, provider: "local", address: server.url, model: "gemma4" }) };
    const keys = keyFor("unused");
    const usage = new RememberingUsage();
    const off = createAiService({ settings, keys, usage, transport: { resolver: noNetwork.resolver } });
    expect(await off.draftGuestMessage(guest)).toEqual({ ok: false, reason: "local_off", message: AI_ERROR_MESSAGES.local_off });
    expect(server.requests).toHaveLength(0);

    const on = createAiService({ settings, keys, usage, allowPrivateNetworks: true, transport: { resolver: noNetwork.resolver } });
    expect((await on.draftGuestMessage(guest)).ok).toBe(true);
    expect(keys.asked).toHaveLength(0);
    expect(usage.entries).toMatchObject([{ provider: "local", model: "gemma4", inputTokens: 5, outputTokens: 6 }]);
    expect(usage.entries[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });
});
