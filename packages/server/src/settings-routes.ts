import type { ServerResponse } from "node:http";
import { dailyUpdateCheck } from "./about-section.js";
import { ownerRefusal } from "./settings-errors.js";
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

/** A connector's own refusal reaches the owner as its sentence; anything else stays unexpected. */
async function refusing<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw ownerRefusal(error) ?? error;
  }
}

// The address may carry a one-time code: keep it out of caches and out of the next page's referrer.
const PUBLIC_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };

/**
 * A redirect may only stay on this server: one leading slash, and no backslash, tab or
 * other control character anywhere, because browsers drop or rewrite those and
 * "/<tab>/other.example" would leave.
 */
const STAYS_HERE = /^\/(?!\/)[^\\\u0000-\u001f\u007f]*$/;

function sendPage(response: ServerResponse, status: number, html: string): void {
  response.writeHead(status, {
    ...PUBLIC_HEADERS,
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"
  });
  response.end(html);
}

const escaped = (text: string): string =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

/** What the owner sees when a section's route fails: one sentence and the way back to the section. */
function failurePage(sectionId: string, sentence: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<title>OpenRegulars</title><body style="font-family: system-ui, sans-serif; max-width: 34rem; margin: 4rem auto; padding: 0 1rem">`
    + `<p>${escaped(sentence)}</p><p><a href="/admin/?section=${sectionId}">Back to Settings</a></p></body></html>`;
}

/**
 * Answers a section's own route, such as a sign-in callback. Resolves false
 * when the request is not for one. Nobody is signed in here; see
 * SettingsPublicRoute. `admit` is asked once the route is known and before it
 * runs; when it returns false it has already answered (the rate limit).
 * Nothing the route throws reaches the browser as an API error: a connector's
 * own refusal becomes a page with its sentence, anything else a page that
 * says nothing about it.
 */
export async function answerSettingsPublicRoute(
  settings: SettingsService,
  request: { method: string; path: string; query: URLSearchParams },
  response: ServerResponse,
  admit: () => boolean = () => true
): Promise<boolean> {
  const route = settings.publicRoutes().find(({ method, path }) => method === request.method && path === request.path);
  if (!route) return false;
  if (!admit()) return true;
  try {
    const answer = await route.respond(request.query);
    if ("redirect" in answer) {
      if (!STAYS_HERE.test(answer.redirect)) throw new Error("A settings route may only redirect within this server");
      response.writeHead(303, { ...PUBLIC_HEADERS, location: answer.redirect });
      response.end();
    } else {
      sendPage(response, answer.status, answer.html);
    }
  } catch (error) {
    if (response.headersSent) throw error;
    const refusal = ownerRefusal(error);
    sendPage(response, refusal?.status ?? 500, failurePage(
      route.sectionId,
      refusal?.message ?? "Something went wrong on this server. Go back to Settings and try again."
    ));
  }
  return true;
}

/** Every settings path and its methods, for 405 answers and request metrics. */
export function settingsRoutePaths(settings: SettingsService): Array<[string, string[]]> {
  return [
    [BASE, ["GET"]],
    ...settings.publicRoutes().map(({ method, path }): [string, string[]] => [path, [method]]),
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
      respond: (body) => refusing(settings.update(sectionId, body))
    };
  }
  if (method === "POST" && action !== undefined && settings.actionNames(sectionId).includes(action)) {
    return {
      write: true,
      respond: (body, actor) => refusing(settings.run(sectionId, action, body, actor))
    };
  }
  return undefined;
}
