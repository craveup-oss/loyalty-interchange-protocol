import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { AiError, type AiErrorKind } from "./errors.js";
import type { AiAnswer, AiGenerateRequest, AiProvider } from "./types.js";

export interface AiObjectFormat<S extends TSchema> {
  name: string;
  schema: S;
}

export interface AiObjectOptions<T> {
  /** A further check in code. Return what is wrong, in words the model can act on, or nothing. */
  check?: (value: T) => string | undefined;
  /** The failure to report when `check` still objects after the second answer. */
  rejectedAs?: AiErrorKind;
}

type Judged<T> = { value: T } | { problem: string; kind: AiErrorKind };

function jsonFrom(text: string): unknown {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text.trim());
  return JSON.parse(fenced?.[1] ?? text) as unknown;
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
  const problem = options.check?.(parsed);
  return problem === undefined ? { value: parsed } : { problem, kind: options.rejectedAs ?? "malformed" };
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
  const ask = async (prompt: string): Promise<Judged<Static<S>>> => {
    const answer = await provider.generate({ ...request, prompt, format });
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
