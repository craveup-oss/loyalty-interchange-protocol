import { SecretBox, SettingsService, aboutSection, type AboutSectionOptions } from "@loyalty-interchange/server";
import { MASTER, MemoryStore } from "./settings-fixtures.js";

/** GitHub's answer for a release, with a link that must never be used. */
export const release = (tag: string): Response =>
  new Response(JSON.stringify({ tag_name: tag, html_url: "https://elsewhere.example.test/notes" }), { status: 200 });

/** Settings holding only About, at version 0.3.2 unless told otherwise. */
export async function about(options: Partial<AboutSectionOptions> = {}, store = new MemoryStore()) {
  const settings = await SettingsService.create({
    store,
    secrets: new SecretBox({ source: { kind: "memory", key: MASTER }, scope: "test" }),
    sections: [aboutSection({
      version: "0.3.2",
      storage: { driver: "sqlite", persistent: true },
      telemetry: () => ({ enabled: false }),
      ...options
    })]
  });
  return { settings, store };
}

export const press = (settings: SettingsService) => settings.run("about", "check-updates", {}, "owner-1");
