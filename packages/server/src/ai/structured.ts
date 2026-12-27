import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { AiError, type AiErrorKind } from "./errors.js";
import type { AiAnswer, AiGenerateRequest, AiProvider } from "./types.js";

export interface AiObjectFormat<S extends TSchema> {
  name: string;
  schema: S;
}

/** What a further check found: fixed words the model can act on, and the failure to report if it happens twice. */
export interface AiObjectProblem {
  problem: string;
  kind: AiErrorKind;
}

export interface AiObjectOptions<T> {
  /** A further check in code. Its words must be our own, never the model's. */
  check?: (value: T) => AiObjectProblem | undefined;
  /** The longest all attempts together may take. Absent means each attempt has the request's own timeout. */
  budgetMs?: number | undefined;
}

type Judged<T> = { value: T } | AiObjectProblem;

const FENCE = "```";

/** The JSON in an answer, with or without a code fence around it. No pattern is run on the text: an answer can be huge and hostile. */
function jsonFrom(answer: string): unknown {
  const text = answer.trim();
  if (text.length < 2 * FENCE.length || !text.startsWith(FENCE) || !text.endsWith(FENCE)) return JSON.parse(text) as unknown;
  const inside = text.slice(FENCE.length, -FENCE.length);
  return JSON.parse(inside.startsWith("json") ? inside.slice(4) : inside) as unknown;
}

function judge<S extends TSchema>(answer: AiAnswer, schema: S, options: AiObjectOptions<Static<S>>): Judged<Static<S>> {
  if (answer.finish === "schema_failed") return { problem: "It did not follow the required JSON shape.", kind: "malformed" };
  let parsed: unknown;
  try {
    parsed = jsonFrom(answer.text);
  } catch {
    return { problem: "It was not valid JSON.", kind: "malformed" };
  }
  if (!Value.Check(schema, parsed)) return { problem: "It did not have exactly the fields asked for.", kind: "malformed" };
  return options.check?.(parsed) ?? { value: parsed };
}

/**
 * Asks for an object and checks it against the schema here, whatever the provider claims
 * to enforce. On a mismatch it asks exactly once more, stating the problem in our own
 * words (the rejected answer is not sent back), and then fails. Refusals, cut-off answers
 * and provider failures are not retried.
 */
export async function generateAiObject<S extends TSchema>(
  provider: AiProvider,
  request: Omit<AiGenerateRequest, "format">,
  format: AiObjectFormat<S>,
  options: AiObjectOptions<Static<S>> = {}
): Promise<Static<S>> {
  const started = performance.now();
  const ask = async (prompt: string): Promise<Judged<Static<S>>> => {
    const left = options.budgetMs === undefined ? undefined : Math.ceil(options.budgetMs - (performance.now() - started));
    if (left !== undefined && left <= 0) throw new AiError("timeout");
    const timeoutMs = left === undefined ? request.timeoutMs : Math.min(left, request.timeoutMs ?? left);
    const answer = await provider.generate({ ...request, prompt, format, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    if (answer.finish === "refused") throw new AiError("refused");
    if (answer.finish === "cut_off") throw new AiError("cut_off");
    return judge(answer, format.schema, options);
  };
  const first = await ask(request.prompt);
  if ("value" in first) return first.value;
  const second = await ask(`${request.prompt}\n\nYour previous answer could not be used. ${first.problem} Answer again with that fixed.`);
  if ("value" in second) return second.value;
  throw new AiError(second.kind);
}
