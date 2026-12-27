import { adminWrite } from "../admin-api.js";
import { adminPath } from "../admin-path.js";
import type { SectionChange, SectionView, SettingsView } from "./types.js";

const BASE = "/admin/api/v1/settings";

export async function loadSettings(): Promise<SettingsView> {
  const response = await fetch(adminPath(BASE), { credentials: "same-origin" });
  const settings = response.ok
    ? await response.json().catch(() => undefined) as SettingsView | undefined
    : undefined;
  if (!settings?.sections) throw new Error("Settings could not be loaded. Try again.");
  return settings;
}

export function saveSection(id: string, change: SectionChange): Promise<{ revision: number; section: SectionView }> {
  return adminWrite(`${BASE}/${id}`, "PUT", change);
}

export function runSectionAction(
  id: string,
  action: string,
  input: Record<string, unknown> = {}
): Promise<{ revision: number; section: SectionView; result: unknown }> {
  return adminWrite(`${BASE}/${id}/${action}`, "POST", input);
}
