import { adminPath } from "./admin-path.js";

function adminCsrfToken(): string {
  const cookie = document.cookie
    .split(";")
    .map((value) => value.trim())
    .find((value) => value.startsWith("lip_admin_csrf="));
  return cookie ? decodeURIComponent(cookie.slice("lip_admin_csrf=".length)) : "";
}

export async function adminWrite<T = unknown>(path: string, method: string, body: unknown): Promise<T> {
  const response = await fetch(adminPath(path), {
    method,
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      "x-lip-csrf": adminCsrfToken()
    },
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => undefined) as { detail?: string; title?: string } | undefined;
    throw new Error(problem?.detail ?? problem?.title ?? `Admin API returned HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
}

export async function startAdminSession(apiKey: string): Promise<void> {
  const response = await fetch(adminPath("/admin/api/v1/session"), {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: apiKey })
  });
  if (!response.ok) throw new Error("The API key was not accepted.");
}

export function messageOf(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}
