import {
  SettingsService,
  type GoogleEndpoints,
  type SettingsSectionContext,
  type SettingsSectionStore
} from "@loyalty-interchange/server";
import type { GoogleSettings } from "../../packages/server/src/settings-google-stores.js";
import { googleSettingsSection } from "../../packages/server/src/settings-google.js";
import type { FakeGoogle } from "./google-fakes.js";
import { MemoryStore, box } from "./settings-fixtures.js";

export const PAGE = "http://127.0.0.1:4100";
export const REDIRECT = `${PAGE}/admin/api/v1/connect/google/callback`;
export const CALLBACK_PATH = "/admin/api/v1/connect/google/callback";
export const BACK = "/admin/?section=google&google=back";
export const OWNER = "owner-1";

/** What the section reads from its context; the rest of the platform is not involved. */
export const context = (publicUrl?: string): SettingsSectionContext =>
  ({ storage: { driver: "sqlite", persistent: true }, ...(publicUrl ? { publicUrl } : {}) }) as unknown as SettingsSectionContext;

export interface Told {
  ok: boolean;
  message?: string;
}

export interface GoogleHarness {
  settings: SettingsService;
  store: MemoryStore;
  section: SettingsSectionStore<GoogleSettings>;
  run<T = Told>(action: string, input?: Record<string, unknown>, actor?: string): Promise<T>;
  view(): Promise<{ values: GoogleSettings; info: Record<string, unknown>; status: { tone: string; main: string; quiet?: string; problem?: { message: string; fix: string } }; secrets: Record<string, unknown> }>;
  /** Google sending the browser back to the callback. */
  arrive(query: Record<string, string>): Promise<string>;
  /** Saves the client, signs in at the fake and finishes in the same browser. */
  connect(actor?: string): Promise<Told>;
}

export async function googleHarness(google: FakeGoogle, endpoints: GoogleEndpoints, options: {
  store?: MemoryStore;
  secrets?: ReturnType<typeof box>;
  publicUrl?: string;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
} = {}): Promise<GoogleHarness> {
  const store = options.store ?? new MemoryStore();
  const definition = googleSettingsSection(context(options.publicUrl), {
    endpoints,
    ...(options.now ? { now: options.now } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {})
  });
  const settings = await SettingsService.create({ store, secrets: options.secrets ?? box(), sections: [definition!] });
  const run = async <T>(action: string, input: Record<string, unknown> = {}, actor = OWNER): Promise<T> =>
    (await settings.run("google", action, input, actor)).result as T;
  const arrive = async (query: Record<string, string>): Promise<string> => {
    const answer = await settings.publicRoutes().find(({ path }) => path === CALLBACK_PATH)!.respond(new URLSearchParams(query));
    return "redirect" in answer ? answer.redirect : `status ${answer.status}`;
  };
  return {
    settings,
    store,
    section: settings.section<GoogleSettings>("google"),
    run,
    arrive,
    view: async () => (await settings.view()).sections["google"] as never,
    connect: async (actor = OWNER) => {
      google.redirectUris = [REDIRECT];
      await run("save-client", { client_id: google.clientId }, actor);
      await settings.update("google", { secrets: { client_secret: google.clientSecret } });
      const { url, binding } = await run<{ url: string; binding: string }>("connect", { page: PAGE }, actor);
      await arrive(await google.consent(url) as Record<string, string>);
      return run("finish", { binding }, actor);
    }
  };
}
