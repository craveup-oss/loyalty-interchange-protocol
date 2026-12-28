import { GOOGLE_CALLBACK_PATH } from "./google/redirect-uri.js";
import { googleEndpointsFromEnvironment, isLoopbackHost, type GoogleEndpoints } from "./google/endpoints.js";
import type { SettingsSectionContext } from "./settings-context.js";
import { GoogleActions } from "./settings-google-actions.js";
import { validateGoogleFields } from "./settings-google-fields.js";
import { GOOGLE_UNREADABLE, type GoogleSettings } from "./settings-google-stores.js";
import { googleFacts, googleInfo } from "./settings-google-view.js";
import { settingsSection, type RegisteredSettingsSection } from "./settings.js";

/** The one place the callback ever sends a browser. `google=back` tells the page to finish the sign-in. */
const BACK_TO_SECTION = "/admin/?section=google&google=back";

/** For tests. A server reads its environment instead. */
export interface GoogleSectionOptions {
  endpoints?: GoogleEndpoints;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

/** Google's real addresses, or a stand-in on this machine for automated tests. Never both a stand-in and a public server. */
function endpointsFor(publicUrl: string | undefined): GoogleEndpoints {
  const endpoints = googleEndpointsFromEnvironment(process.env);
  if (endpoints.test && publicUrl !== undefined && !isLoopbackHost(new URL(publicUrl).hostname)) {
    throw new Error("LIP_GOOGLE_TEST_BASE_URL is only for automated tests and cannot be used on a server with a public address. Remove it to use Google.");
  }
  return endpoints;
}

/**
 * Google in Settings: the owner's own client, the connected mail account, and
 * a test email to that account. Nothing here can email a guest: the Gmail
 * messaging adapter is not registered anywhere.
 */
export function googleSettingsSection(
  context: SettingsSectionContext,
  options: GoogleSectionOptions = {}
): RegisteredSettingsSection | undefined {
  const { publicUrl } = context;
  const endpoints = options.endpoints ?? endpointsFor(publicUrl);
  const now = options.now ?? Date.now;
  const google = new GoogleActions({
    endpoints,
    publicUrl,
    now,
    // Looked up when used, so a replaced global fetch is respected.
    fetch: options.fetch ?? ((...input) => globalThis.fetch(...input))
  });
  return settingsSection<GoogleSettings>({
    id: "google",
    defaults: () => ({}),
    validate: validateGoogleFields,
    secrets: {
      // These two first, because an unreadable one means the server's secret key changed: that comes before entering anything again.
      refresh_token: { label: "Google connection", internal: true, required: true, fix: GOOGLE_UNREADABLE.fix },
      signing_key: { label: "Google sign-in key", internal: true, required: true, fix: GOOGLE_UNREADABLE.fix },
      client_secret: { label: "client secret", required: true }
    },
    facts: (snapshot) => googleFacts(snapshot, endpoints.test),
    info: (snapshot) => googleInfo(snapshot, { now: now(), testMode: endpoints.test, publicUrl }),
    actions: {
      prepare: (action) => google.prepare(action),
      "save-client": (action) => google.saveClient(action),
      connect: (action) => google.connect(action),
      finish: (action) => google.finish(action),
      disconnect: (action) => google.disconnect(action),
      "preview-test": (action) => google.previewTest(action),
      "send-test": (action) => google.sendTest(action)
    },
    routes: [{
      method: "GET",
      path: GOOGLE_CALLBACK_PATH,
      handle: async ({ query }) => {
        google.arrive(query);
        return { redirect: BACK_TO_SECTION };
      }
    }]
  });
}
