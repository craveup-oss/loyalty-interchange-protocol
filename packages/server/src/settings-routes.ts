import { dailyUpdateCheck } from "./about-section.js";
import type { SettingsService, SettingsView } from "./settings.js";

const BASE = "/admin/api/v1/settings";

export interface SettingsRoute {
  /** Writes need a workspace administrator and, for sessions, the CSRF token. */
  write: boolean;
  /** Refusals are thrown as SettingsError. `canEdit`: this sign-in may change settings. */
  respond(body: unknown, actor: string, canEdit: boolean): Promise<unknown>;
}

/** Someone who may only look learns whether a secret is set, never how it ends. */
function withoutSecretEndings(view: SettingsView): SettingsView {
  return {
    ...view,
    sections: Object.fromEntries(Object.entries(view.sections).map(([id, section]) => [id, {
      ...section,
      secrets: Object.fromEntries(
        Object.entries(section.secrets).map(([name, { last4: _ending, ...state }]) => [name, state])
      )
    }]))
  };
}

/**
 * What the Admin snapshot says about Settings. The snapshot is read whenever
 * someone uses Admin, so this is also where the daily update check starts; it
 * never waits for the answer.
 */
export function settingsSnapshotFields(settings: SettingsService): Record<string, unknown> {
  void dailyUpdateCheck(settings);
  return { settings_available: true, ...settings.shell() };
}

/** Every settings path and its methods, for 405 answers and request metrics. */
export function settingsRoutePaths(settings: SettingsService): Array<[string, string[]]> {
  return [
    [BASE, ["GET"]],
    ...settings.sectionIds().flatMap((id): Array<[string, string[]]> => [
      [`${BASE}/${id}`, ["PUT"]],
      ...settings.actionNames(id).map((action): [string, string[]] => [`${BASE}/${id}/${action}`, ["POST"]])
    ])
  ];
}

export function matchSettingsRoute(
  settings: SettingsService,
  method: string,
  path: string
): SettingsRoute | undefined {
  if (method === "GET" && path === BASE) {
    return {
      write: false,
      respond: async (_body, _actor, canEdit) => {
        const view = await settings.view();
        return { ...(canEdit ? view : withoutSecretEndings(view)), can_edit: canEdit };
      }
    };
  }
  if (!path.startsWith(`${BASE}/`)) return undefined;
  const [sectionId, action, ...rest] = path.slice(BASE.length + 1).split("/");
  if (!sectionId || rest.length > 0 || !settings.sectionIds().includes(sectionId)) return undefined;
  if (method === "PUT" && action === undefined) {
    return {
      write: true,
      respond: (body) => settings.update(sectionId, body)
    };
  }
  if (method === "POST" && action !== undefined && settings.actionNames(sectionId).includes(action)) {
    return {
      write: true,
      respond: (body, actor) => settings.run(sectionId, action, body, actor)
    };
  }
  return undefined;
}
