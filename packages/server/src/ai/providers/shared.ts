import { AiError } from "../errors.js";
import type { AiModelOption, AiTokenCount } from "../types.js";

export type Json = Record<string, unknown>;

/** A JSON object, or the answer is unusable. */
export function objectFrom(value: unknown): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new AiError("malformed");
  return value as Json;
}

export function listFrom(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new AiError("malformed");
  return value;
}

export function textFrom(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const MOST_TOKENS = 10_000_000;

/** A provider that leaves the count out has not reported zero, and a count no request could reach is not believed. */
export function tokenCount(value: unknown): AiTokenCount {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MOST_TOKENS ? value : "not_reported";
}

export function endpoint(base: URL, path: string): URL {
  const url = new URL(base);
  url.pathname = `${base.pathname.replace(/\/+$/, "")}${path}`;
  return url;
}

export function requireModel(model: string | undefined): string {
  if (!model) throw new AiError("no_model");
  return model;
}

/** A list with nothing in it cannot be chosen from, so it is a failure with its own reason. */
export function someModels(models: AiModelOption[]): AiModelOption[] {
  if (models.length === 0) throw new AiError("no_models");
  return models;
}

/** Entries with no usable id are skipped. */
export function modelOptions(entries: unknown[], idField: string, nameField?: string): AiModelOption[] {
  return entries.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const record = entry as Json;
    const id = textFrom(record[idField]);
    if (!id) return [];
    return [{ id, name: (nameField && textFrom(record[nameField])) || id }];
  });
}
