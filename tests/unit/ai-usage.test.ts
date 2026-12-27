import { describe, expect, it } from "vitest";
import { AI_TASKS, summarizeAiUsage, type AiUsageEntry } from "../../packages/server/src/ai/usage.js";

const entry = (overrides: Partial<AiUsageEntry>): AiUsageEntry => ({
  at: "2026-12-05T10:00:00.000Z",
  task: "guest_draft",
  provider: "mistral",
  model: "mistral-small-latest",
  inputTokens: 300,
  outputTokens: 70,
  durationMs: 900,
  ok: true,
  ...overrides
});

describe("AI usage by task and period", () => {
  it("shows a request that was reserved and never settled", () => {
    const { at, task, provider, model } = entry({});
    expect(summarizeAiUsage([entry({}), { at, task, provider, model }])).toEqual([
      { period: "2026-12", task: "guest_draft", requests: 2, failed: 0, unsettled: 1, inputTokens: 300, outputTokens: 70, unreportedRequests: 1 }
    ]);
  });

  it("knows the three things AI is used for", () => {
    expect([...AI_TASKS]).toEqual(["guest_draft", "daily_note", "connection_test"]);
  });

  it("adds up requests and tokens per month and task, newest month first", () => {
    const rows = summarizeAiUsage([
      entry({}),
      entry({ at: "2026-12-09T10:00:00.000Z", inputTokens: 200, outputTokens: 30, ok: false }),
      entry({ at: "2026-12-10T08:00:00.000Z", task: "daily_note", provider: "lm-studio", inputTokens: 90, outputTokens: 25 }),
      entry({ at: "2026-11-30T23:59:59.000Z", task: "connection_test", inputTokens: 12, outputTokens: 2 })
    ]);
    expect(rows).toEqual([
      { period: "2026-12", task: "guest_draft", requests: 2, failed: 1, unsettled: 0, inputTokens: 500, outputTokens: 100, unreportedRequests: 0 },
      { period: "2026-12", task: "daily_note", requests: 1, failed: 0, unsettled: 0, inputTokens: 90, outputTokens: 25, unreportedRequests: 0 },
      { period: "2026-11", task: "connection_test", requests: 1, failed: 0, unsettled: 0, inputTokens: 12, outputTokens: 2, unreportedRequests: 0 }
    ]);
  });

  it("says tokens were not reported instead of showing zero", () => {
    const none = summarizeAiUsage([entry({ inputTokens: "not_reported", outputTokens: "not_reported" }), entry({ inputTokens: "not_reported", outputTokens: "not_reported", ok: false })]);
    expect(none).toEqual([{ period: "2026-12", task: "guest_draft", requests: 2, failed: 1, unsettled: 0, inputTokens: "not_reported", outputTokens: "not_reported", unreportedRequests: 2 }]);
    const some = summarizeAiUsage([entry({}), entry({ inputTokens: "not_reported", outputTokens: 40 })]);
    expect(some).toEqual([{ period: "2026-12", task: "guest_draft", requests: 2, failed: 0, unsettled: 0, inputTokens: 300, outputTokens: 110, unreportedRequests: 1 }]);
  });

  it("has nothing to show for no requests, and no room for content", () => {
    expect(summarizeAiUsage([])).toEqual([]);
    expect(Object.keys(summarizeAiUsage([entry({})])[0]!).sort()).toEqual(["failed", "inputTokens", "outputTokens", "period", "requests", "task", "unreportedRequests", "unsettled"]);
  });
});
