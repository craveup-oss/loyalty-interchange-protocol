import type { AiUsageLedger } from "./ai-usage-store.js";
import { describeAiDataFlow, type AiDataFlow } from "./ai/data-flow.js";
import { AI_ERROR_MESSAGES } from "./ai/errors.js";
import { AI_DEFAULT_GUIDANCE, AI_GUIDANCE_LIMIT, AI_LOCKED_RULES, AI_PROMISE_RULE } from "./ai/guidance.js";
import { aiCurrentTest, aiTimeoutMs } from "./ai/settings.js";
import { AI_PROVIDER_TRAITS } from "./ai/traits.js";
import { AI_PROVIDER_KINDS, type AiProviderKind } from "./ai/types.js";
import { aiMonthStart, summarizeAiUsage } from "./ai/usage.js";
import type { SettingsSectionSnapshot, SettingsValues } from "./settings-section.js";
import type { SectionFacts } from "./settings-status.js";
import { PROVIDER_NAMES, aiMissing, aiListStamp, aiMissingWords, aiSettingsFrom, aiSettingsStamp, type AiSectionValues } from "./settings-ai-values.js";

type Snapshot = SettingsSectionSnapshot<AiSectionValues>;

export interface AiSectionInfoOptions {
  allowPrivate: boolean;
  usage: AiUsageLedger;
  now: () => Date;
}

function flowFor(settings: { provider: AiProviderKind; address?: string | undefined; model?: string | undefined }, allowPrivate: boolean): SettingsValues {
  const flow: AiDataFlow = describeAiDataFlow(settings, { allowPrivateNetworks: allowPrivate });
  return {
    ...(flow.host === undefined ? {} : { host: flow.host }),
    address_on_own_network: flow.addressOnOwnNetwork,
    destination: flow.destination,
    leaves: flow.leaves,
    never_leaves: flow.neverLeaves
  };
}

/** Each card as the screen needs it before it is chosen: at its own address, with no model. */
function cards(allowPrivate: boolean): SettingsValues {
  return Object.fromEntries(AI_PROVIDER_KINDS.map((provider) => {
    const traits = AI_PROVIDER_TRAITS[provider];
    return [provider, {
      key: traits.key,
      available: allowPrivate || !traits.ownHardware,
      thinking: traits.thinkingSwitch,
      address: traits.fixedAddress === undefined,
      ...(traits.defaultAddress === undefined ? {} : { default_address: traits.defaultAddress }),
      default_timeout_seconds: aiTimeoutMs({ provider }) / 1000,
      flow: flowFor({ provider }, allowPrivate)
    }];
  }));
}

function shownTest(values: AiSectionValues): SettingsValues | undefined {
  const test = aiCurrentTest(aiSettingsFrom(values));
  if (!test) return undefined;
  return test.ok
    ? { ok: true, at: test.at, model: test.model ?? "", seconds: Math.round((test.responseMs ?? 0) / 100) / 10 }
    : { ok: false, at: test.at, message: AI_ERROR_MESSAGES[test.reason ?? "service_error"] };
}

async function usage({ usage: ledger, now }: AiSectionInfoOptions): Promise<SettingsValues> {
  try {
    const entries = await ledger.entries();
    const since = aiMonthStart(now());
    return {
      rows: summarizeAiUsage(entries).map((row) => ({
        period: row.period,
        task: row.task,
        requests: row.requests,
        failed: row.failed,
        unsettled: row.unsettled,
        input_tokens: row.inputTokens,
        output_tokens: row.outputTokens,
        unreported_requests: row.unreportedRequests
      })),
      this_month: entries.filter(({ at }) => at >= since).length
    };
  } catch {
    // Settings must still open when the count cannot be read. The screen says so in its place.
    return { unavailable: true };
  }
}

export function aiSectionWords(options: AiSectionInfoOptions) {
  const { allowPrivate } = options;
  const missingFor = ({ values, secrets }: Snapshot) => aiMissing(values, secrets["api_key"]?.set === true, allowPrivate);

  function facts(snapshot: Snapshot): SectionFacts {
    const { values } = snapshot;
    if (!values.enabled) return { on: false, main: "Off" };
    const main = values.model ? `${PROVIDER_NAMES[values.provider]} · ${values.model}` : PROVIDER_NAMES[values.provider];
    const missing = missingFor(snapshot);
    if (missing.length > 0) return { on: true, main, problem: { message: "AI is on but cannot write anything yet.", fix: `${aiMissingWords(missing)}.` } };
    const test = aiCurrentTest(aiSettingsFrom(values));
    if (test?.ok === false) return { on: true, main, notice: "The last connection test failed" };
    return { on: true, main, quiet: test ? "Connection tested" : "Not tested since your last change" };
  }

  /** Read by everyone who may open Settings, so it asks no provider anything. */
  async function info(snapshot: Snapshot): Promise<SettingsValues> {
    const { values } = snapshot;
    const test = shownTest(values);
    return {
      private_addresses: allowPrivate,
      provider_name: PROVIDER_NAMES[values.provider],
      cards: cards(allowPrivate),
      flow: flowFor(values, allowPrivate),
      default_timeout_seconds: aiTimeoutMs({ provider: values.provider, address: values.address }) / 1000,
      missing: missingFor(snapshot),
      ...(test ? { test } : {}),
      stamp: aiSettingsStamp(values),
      list_for: aiListStamp(values),
      guidance: { built_in: AI_DEFAULT_GUIDANCE, limit: AI_GUIDANCE_LIMIT, fixed_rules: AI_LOCKED_RULES, promise_rule: AI_PROMISE_RULE },
      usage: await usage(options)
    };
  }

  return { facts, info };
}
