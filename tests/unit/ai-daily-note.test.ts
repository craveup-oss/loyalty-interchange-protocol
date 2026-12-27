import { describe, expect, it } from "vitest";
import { AI_DAILY_NOTE_LONGEST_WAIT_MS, aiDailyNoteCacheKey, buildDailyNotePrompt, draftDailyNote, findDailyNoteProblem, type DailyNoteNumbers } from "../../packages/server/src/ai/daily-note.js";
import { createAiProvider } from "../../packages/server/src/ai/provider.js";
import { createAiService } from "../../packages/server/src/ai/service.js";
import { type AiProvider, type AiSettings } from "../../packages/server/src/ai/types.js";
import { KEY, RememberingUsage, chatAnswer, hostedTransport, noNetwork, useFakes, type FakeAi, type FakeAiReply } from "./ai-fake-provider.js";

const HOSTED = "https://ai.example.test";
const fake = useFakes();
const up: DailyNoteNumbers = { visitsLast7Days: 48, visitsWeekBefore: 41, guestsCloseToReward: 3 };
const down: DailyNoteNumbers = { visitsLast7Days: 30, visitsWeekBefore: 41, guestsCloseToReward: 0 };
const level: DailyNoteNumbers = { visitsLast7Days: 41, visitsWeekBefore: 41, guestsCloseToReward: 1 };
const builtIn = "48 visits in the last 7 days. 7 visits more than the week before.";
const says = (note: string): FakeAiReply => ({ body: chatAnswer({}, { content: JSON.stringify({ note }) }) });
const provider = (server: FakeAi): AiProvider =>
  createAiProvider({ provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1" }, { apiKey: KEY, transport: hostedTransport(HOSTED, server) });

describe("daily note request", () => {
  it("sends three numbers and nothing about any guest", () => {
    const { system, prompt } = buildDailyNotePrompt(up);
    const data = JSON.parse(prompt.slice(prompt.indexOf("DATA\n") + 5, prompt.indexOf("\nEND DATA"))) as unknown;
    expect(data).toEqual({ visitsInTheLast7Days: 48, visitsInTheWeekBefore: 41, guestsCloseToAReward: 3 });
    expect(system).toContain("Use only the three numbers");
    expect(system).toContain("one or two");
    expect(`${system}\n${prompt}`).not.toMatch(/firstName|ownerNote|"restaurant"/);
  });

  it("carries nothing else that was on the object it was given", () => {
    const withExtras = { ...up, guests: [{ name: "Marisol Ortega", email: "marisol@example.test" }], restaurantName: "Quince Street Diner" } as DailyNoteNumbers;
    const sent = JSON.stringify(buildDailyNotePrompt(withExtras));
    for (const detail of ["Marisol", "example.test", "Quince"]) expect(sent).not.toContain(detail);
  });

  it.each([
    { ...up, visitsLast7Days: -1 },
    { ...up, visitsWeekBefore: 4.5 },
    { ...up, guestsCloseToReward: Number.NaN },
    { ...up, visitsLast7Days: "48" as unknown as number }
  ])("refuses numbers that are not plain counts", (numbers) => {
    expect(() => buildDailyNotePrompt(numbers)).toThrowError(expect.objectContaining({ kind: "malformed" }));
  });

  it("words the request by creativity step without changing the numbers", () => {
    expect(buildDailyNotePrompt(up, "precise").system).toContain("Stay close to the numbers");
    expect(buildDailyNotePrompt(up, "expressive").system).toContain("The numbers stay exactly as given");
    expect(buildDailyNotePrompt(up, "expressive").prompt).toBe(buildDailyNotePrompt(up).prompt);
  });
});

describe("daily note check", () => {
  it.each([
    [up, "A good week: 48 visits in the last 7 days, up from 41 the week before. 3 guests are close to a reward."],
    [up, "You had 48 visits this week, 7 more than last week, and 3 guests are close to a reward."],
    [down, "A quieter week with 30 visits, down from 41 the week before."],
    [down, "30 visits in the last 7 days, 11 fewer than the week before. No guests are close to a reward right now."],
    [level, "Steady as she goes: 41 visits, the same as the week before. 1 guest is close to a reward."],
    [up, "Seven more visits than the week before, and three guests are close to a reward."],
    [up, "48 visits in the last seven days, up from 41 the week before."],
    [up, "Tuviste 48 visitas en los últimos 7 días, 7 más que la semana anterior, y 3 clientes están cerca de un premio."]
  ])("accepts a note that sticks to the numbers: %o %s", (numbers, note) => {
    expect(findDailyNoteProblem(note, numbers)).toBeUndefined();
  });

  it.each([
    ["a number that was not given", up, "You had 52 visits this week."],
    ["a percentage", up, "Visits are up 17% on the week before."],
    ["the trend the wrong way round", up, "A quieter week: 48 visits, down from 41."],
    ["growth that did not happen", down, "Visits grew to 30 this week from 41."],
    ["a trend when nothing changed", level, "Visits are up: 41 this week and 41 the week before."],
    ["a named guest", up, "48 visits this week, and Marisol is close to a reward."],
    ["a named dish or place", up, "48 visits this week, thanks to the new Pumpkin Ramen."],
    ["a price", up, "48 visits this week, worth $48."],
    ["three sentences", up, "48 visits this week. That is 7 more than before. 3 guests are close to a reward."],
    ["more than one line", up, "48 visits this week.\n3 guests are close to a reward."],
    ["hostile length", up, "9".repeat(2_000_000)],
    ["a link", up, "48 visits this week, see https://example.test"],
    ["a placeholder", up, "48 visits this week at [Restaurant]."],
    ["nothing at all", up, "   "],
    ["a wall of text", up, `48 visits this week ${"and what a week it was ".repeat(15)}.`]
  ])("rejects %s", (_label, numbers, note) => {
    expect(findDailyNoteProblem(note, numbers)).toMatchObject({ kind: "malformed", problem: expect.any(String) });
  });
});

describe("daily note draft", () => {
  it("returns one or two checked sentences and gives the model no tools", async () => {
    const server = await fake(() => says("  A good week: 48 visits, up from 41 the week before.  "));
    expect(await draftDailyNote(provider(server), up)).toBe("A good week: 48 visits, up from 41 the week before.");
    expect(server.bodies()[0]).not.toHaveProperty("tools");
    expect(server.bodies()[0]?.["response_format"]).toMatchObject({ type: "json_schema", json_schema: { name: "daily_note" } });
  });

  it("asks once more with the problem stated, then gives up", async () => {
    const server = await fake((_request, index) => says(index === 0 ? "You had 99 visits this week." : "48 visits this week, up from 41."));
    expect(await draftDailyNote(provider(server), up)).toBe("48 visits this week, up from 41.");
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]?.body).toContain("Your previous answer could not be used.");
    expect(server.requests[1]?.body).not.toContain("99");

    const stubborn = await fake(() => says("You had 99 visits this week."));
    await expect(draftDailyNote(provider(stubborn), up)).rejects.toMatchObject({ kind: "malformed" });
    expect(stubborn.requests).toHaveLength(2);
  });

  it("never waits as long as a draft the owner asked for by hand", async () => {
    let waited: number | undefined;
    const slow: AiProvider = {
      kind: "local",
      model: "gemma4",
      host: "localhost",
      timeoutMs: 180_000,
      listModels: async () => ({ models: [] }),
      generate: async (request) => {
        waited = request.timeoutMs;
        return { text: JSON.stringify({ note: "48 visits this week, up from 41." }), finish: "done", inputTokens: 1, outputTokens: 1 };
      }
    };
    await draftDailyNote(slow, up);
    expect(waited).toBe(AI_DAILY_NOTE_LONGEST_WAIT_MS);
    expect(AI_DAILY_NOTE_LONGEST_WAIT_MS).toBeLessThanOrEqual(20_000);
    await draftDailyNote({ ...slow, timeoutMs: 8_000 }, up);
    expect(waited).toBe(8_000);
    await draftDailyNote(slow, up, { timeoutMs: 500 });
    expect(waited).toBe(500);
  });

  it("shares one wait between the first attempt and the second", async () => {
    const waits: Array<number | undefined> = [];
    const slowThenWrong: AiProvider = {
      kind: "local",
      model: "gemma4",
      host: "localhost",
      timeoutMs: 180_000,
      listModels: async () => ({ models: [] }),
      generate: async (request) => {
        waits.push(request.timeoutMs);
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { text: JSON.stringify({ note: "You had 99 visits this week." }), finish: "done", inputTokens: 1, outputTokens: 1 };
      }
    };
    await expect(draftDailyNote(slowThenWrong, up, { timeoutMs: 400 })).rejects.toMatchObject({ kind: "malformed" });
    expect(waits[0]).toBe(400);
    expect(waits[1]).toBeGreaterThan(0);
    expect(waits[1]).toBeLessThanOrEqual(330);
    waits.length = 0;
    await expect(draftDailyNote(slowThenWrong, up, { timeoutMs: 60 })).rejects.toMatchObject({ kind: "timeout" });
    expect(waits).toHaveLength(1);
  });

  it("gives phase 2 a key to keep one note per day and set of numbers", () => {
    expect(aiDailyNoteCacheKey("2026-12-27", up)).toBe("2026-12-27|48|41|3");
    expect(aiDailyNoteCacheKey("2026-12-27", up)).not.toBe(aiDailyNoteCacheKey("2026-12-28", up));
    expect(aiDailyNoteCacheKey("2026-12-27", up)).not.toBe(aiDailyNoteCacheKey("2026-12-27", down));
  });
});

describe("daily note on Home", () => {
  const settings = (extra: Partial<AiSettings> = {}): AiSettings => ({ enabled: true, provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1", dailyNoteWithAi: true, ...extra });
  function service(server: FakeAi | undefined, saved: AiSettings | undefined, already = 0) {
    const usage = new RememberingUsage(already);
    const { entries } = usage;
    const made = createAiService({
      settings: { read: async () => saved },
      keys: { read: async () => KEY },
      usage,
      transport: server ? hostedTransport(HOSTED, server) : noNetwork,
      now: () => new Date("2026-12-27T08:00:00.000Z")
    });
    return { made, entries };
  }

  it("writes the note with AI when the owner switched that on, and records the request without its content", async () => {
    const server = await fake(() => says("A good week: 48 visits, up from 41 the week before."));
    const { made, entries } = service(server, settings());
    expect(await made.dailyNote({ numbers: up, builtIn })).toEqual({ text: "A good week: 48 visits, up from 41 the week before.", source: "ai" });
    expect(entries).toEqual([
      { at: "2026-12-27T08:00:00.000Z", task: "daily_note", provider: "openai-compatible", model: "house-model-1", inputTokens: 12, outputTokens: 4, durationMs: 0, ok: true }
    ]);
    expect(JSON.stringify(entries)).not.toContain("48");
  });

  it.each([
    ["the daily note switch is off", settings({ dailyNoteWithAi: false })],
    ["the daily note switch was never set", settings({ dailyNoteWithAi: undefined })],
    ["AI is off", settings({ enabled: false })],
    ["nothing is set up", undefined]
  ])("sends nothing and uses the built-in sentence when %s", async (_label, saved) => {
    const { made, entries } = service(undefined, saved);
    expect(await made.dailyNote({ numbers: up, builtIn })).toEqual({ text: builtIn, source: "built_in", reason: "off" });
    expect(entries).toHaveLength(0);
  });

  it("sends nothing once the month's limit is reached", async () => {
    const { made, entries } = service(undefined, settings({ monthlyRequestLimit: 5 }), 5);
    expect(await made.dailyNote({ numbers: up, builtIn })).toEqual({ text: builtIn, source: "built_in", reason: "monthly_limit" });
    expect(entries).toHaveLength(0);
  });

  it("falls back to the built-in sentence when the model fails or breaks the rules", async () => {
    const failing = await fake(() => ({ status: 503, body: {} }));
    expect(await service(failing, settings()).made.dailyNote({ numbers: up, builtIn })).toEqual({ text: builtIn, source: "built_in", reason: "busy" });
    const inventing = await fake(() => says("48 visits this week, thanks to Marisol."));
    const { made, entries } = service(inventing, settings());
    expect(await made.dailyNote({ numbers: up, builtIn })).toEqual({ text: builtIn, source: "built_in", reason: "malformed" });
    expect(entries.map(({ task }) => task)).toEqual(["daily_note", "daily_note"]);
    const badNumbers = service(undefined, settings());
    expect(await badNumbers.made.dailyNote({ numbers: { ...up, visitsLast7Days: -4 }, builtIn })).toEqual({ text: builtIn, source: "built_in", reason: "malformed" });
  });

  it("never fails Home, even when Settings cannot be read", async () => {
    const broken = createAiService({
      settings: { read: () => Promise.reject(new Error("database is down")) },
      keys: { read: async () => KEY },
      usage: new RememberingUsage(),
      transport: noNetwork
    });
    expect(await broken.dailyNote({ numbers: up, builtIn })).toEqual({ text: builtIn, source: "built_in", reason: "service_error" });
  });
});
