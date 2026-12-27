import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { draftDailyNote } from "../../packages/server/src/ai/daily-note.js";
import { draftGuestMessage } from "../../packages/server/src/ai/guest-draft.js";
import { generateAiObject } from "../../packages/server/src/ai/structured.js";
import { type AiProvider } from "../../packages/server/src/ai/types.js";
import { closeModelsAfterEach, input, kindOf, model } from "./ai-draft-kit.js";

closeModelsAfterEach();

/** The most text an answer can carry: the HTTP layer drops anything larger. */
const LARGEST = 2_000_000;
const GENEROUS_MS = 5_000;

const saying = (text: string): AiProvider => ({
  kind: "openai-compatible",
  model: "house-model-1",
  host: "ai.example.test",
  timeoutMs: 60_000,
  listModels: async () => ({ models: [] }),
  generate: async () => ({ text, finish: "done", inputTokens: 1, outputTokens: 1 })
});

async function timed(run: Promise<unknown>): Promise<{ kind: string; ms: number }> {
  const started = performance.now();
  const kind = await kindOf(run);
  return { kind, ms: performance.now() - started };
}

const Schema = Type.Object({ note: Type.String() }, { additionalProperties: false });
const filled = (start: string, filler: string, end: string): string => `${start}${filler.repeat(LARGEST - start.length - end.length)}${end}`;

describe("hostile answers of the largest allowed size", () => {
  it.each([
    ["a code fence that never closes", filled("```", "\n", "x")],
    ["a code fence around blank lines", filled("```json", "\n", "```")],
    ["spaces", filled("", " ", "")],
    ["digits", filled("", "9", "")],
    ["brackets", filled("", "[", "")]
  ])("gives up quickly on %s", async (_label, text) => {
    const { kind, ms } = await timed(generateAiObject(saying(text), { system: "s", prompt: "p" }, { name: "note", schema: Schema }));
    expect(kind).toBe("malformed");
    expect(ms).toBeLessThan(GENEROUS_MS);
  });

  it.each([
    ["digits", "9"],
    ["dots and letters", "a."],
    ["open brackets", "["],
    ["underscores", "_"],
    ["invisible characters", "\u200b"],
    ["line breaks", "\n"]
  ])("throws away a draft made of %s without reading it", async (_label, filler) => {
    const huge = JSON.stringify({ subject: "Hello", body: filler.repeat((LARGEST - 40) / filler.length / (filler === "\n" ? 2 : 1)) });
    const guest = await timed(draftGuestMessage(saying(huge), input));
    expect(guest.kind).toBe("draft_too_long");
    expect(guest.ms).toBeLessThan(GENEROUS_MS);
    const note = await timed(draftDailyNote(saying(huge.replace('"subject":"Hello","body"', '"note"')), { visitsLast7Days: 48, visitsWeekBefore: 41, guestsCloseToReward: 3 }));
    expect(note.kind).toBe("malformed");
    expect(note.ms).toBeLessThan(GENEROUS_MS);
  });

  it("still reads an answer wrapped in a code fence", async () => {
    for (const text of ['```json\n{"note":"ok"}\n```', '```\n{"note":"ok"}```', '  ```{"note":"ok"}```  ', '{"note":"ok"}']) {
      expect(await generateAiObject(saying(text), { system: "s", prompt: "p" }, { name: "note", schema: Schema })).toEqual({ note: "ok" });
    }
  });

  it("drops a local model's thinking, and gives up quickly on thinking that never ends", async () => {
    const thought = await model('  <think>Let me see.\n</think>\n{"subject":"Hello Dana","body":"Hi Dana, come by soon."}');
    expect((await draftGuestMessage(thought.provider, input)).subject).toBe("Hello Dana");
    const dotted = await model('<think>\u0130\u0130\u0130 hmm</think>{"subject":"Hello Dana","body":"Hi Dana, come by soon."}');
    expect((await draftGuestMessage(dotted.provider, input)).subject).toBe("Hello Dana");
    const endless = await model(`${" ".repeat(900_000)}<THINK>${"<think> ".repeat(120_000)}`);
    const { kind, ms } = await timed(draftGuestMessage(endless.provider, input));
    expect(kind).toBe("malformed");
    expect(ms).toBeLessThan(GENEROUS_MS);
  });
});
