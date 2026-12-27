import type { RegisteredSettingsSection } from "./settings-section.js";

const SECTION_ID = /^[a-z][a-z0-9-]{0,39}$/;
const SECRET_NAME = /^[a-z][a-z0-9_]{0,39}$/;
/** What may follow /admin/api/v1/connect/<section-id>/ in a section's own route. */
const ROUTE_REST = /^[a-z0-9-]+(\/[a-z0-9-]+)*$/;
export const SETTINGS_CONNECT_BASE = "/admin/api/v1/connect";

/** Refuses a set of sections that could not be told apart or reached safely. */
export function assertSections(sections: RegisteredSettingsSection[]): void {
  const seen = new Set<string>();
  for (const section of sections) {
    if (!SECTION_ID.test(section.id)) throw new Error(`Invalid settings section id: ${section.id}`);
    if (seen.has(section.id)) throw new Error(`Settings section ${section.id} is registered more than once`);
    seen.add(section.id);
    for (const name of Object.keys(section.secrets ?? {})) {
      if (!SECRET_NAME.test(name)) throw new Error(`Invalid secret name in ${section.id}: ${name}`);
    }
    for (const name of Object.keys(section.actions ?? {})) {
      if (!SECTION_ID.test(name)) throw new Error(`Invalid action name in ${section.id}: ${name}`);
    }
    const base = `${SETTINGS_CONNECT_BASE}/${section.id}/`;
    const routes = new Set<string>();
    for (const { path } of section.routes ?? []) {
      if (!path.startsWith(base) || !ROUTE_REST.test(path.slice(base.length))) {
        throw new Error(`Invalid route in ${section.id}: ${path}`);
      }
      if (routes.has(path)) throw new Error(`Route ${path} is registered more than once`);
      routes.add(path);
    }
  }
}
