import { afterEach } from "vitest";
import { AiError } from "../../packages/server/src/ai/errors.js";
import { type GuestDraftFacts, type GuestDraftInput } from "../../packages/server/src/ai/guest-draft.js";
import { createAiProvider } from "../../packages/server/src/ai/provider.js";
import { type AiProvider } from "../../packages/server/src/ai/types.js";
import { hostedTransport, startFakeAi, type FakeAi, type FakeAiReply, type FakeAiRequest } from "./ai-fake-provider.js";

const HOSTED = "https://ai.example.test";
const open: FakeAi[] = [];

/** Call once at the top of a test file: closes the fake models after each test. */
export function closeModelsAfterEach(): void {
  afterEach(async () => {
    await Promise.all(open.splice(0).map((server) => server.close()));
  });
}

/** A fake model that answers each request with the next scripted text. */
export async function model(...answers: Array<string | Record<string, unknown> | FakeAiReply>): Promise<{ server: FakeAi; provider: AiProvider }> {
  const reply = (_request: FakeAiRequest, index: number): FakeAiReply => {
    const answer = answers[Math.min(index, answers.length - 1)]!;
    const scripted = typeof answer === "object" && !("subject" in answer) && ("status" in answer || "body" in answer || "hang" in answer);
    if (scripted) return answer as FakeAiReply;
    const content = typeof answer === "string" ? answer : JSON.stringify(answer);
    return { body: { model: "house-model-1", choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 200, completion_tokens: 60 } } };
  };
  const server = await startFakeAi(reply);
  open.push(server);
  const provider = createAiProvider({ provider: "openai-compatible", address: `${HOSTED}/v1`, model: "house-model-1" }, { transport: hostedTransport(HOSTED, server) });
  return { server, provider };
}

export const sent = (server: FakeAi, index = 0): { system: string; prompt: string } => {
  const messages = server.bodies()[index]?.["messages"] as Array<{ role: string; content: string }>;
  return { system: messages[0]!.content, prompt: messages[1]!.content };
};
export const dataBlock = (prompt: string): unknown => JSON.parse(prompt.slice(prompt.indexOf("DATA\n") + 5, prompt.indexOf("\nEND DATA")));

export async function kindOf(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    return error instanceof AiError ? error.kind : `other: ${String(error)}`;
  }
  return "no error";
}

export const facts: GuestDraftFacts = { firstName: "Dana", visitCount: 9, daysSinceLastVisit: 41, reward: { name: "Free Coffee", remaining: 1, unit: "visits" } };
export const input: GuestDraftInput & { otherRewardNames: readonly string[] } = { restaurantName: "Harbor Noodle House", tone: "warm", reason: { kind: "almost_at_reward" }, facts, otherRewardNames: [] };
export const body = (text: string): { subject: string; body: string } => ({ subject: "Hello from Harbor Noodle House", body: text });
export const good = {
  subject: "One visit to go, Dana",
  body: "Hi Dana,\n\nYou have stopped by 9 times, and you are just 1 visit away from your Free Coffee. We would love to see you again.\n\nHarbor Noodle House"
};
