import type { SectionProps } from "../types.js";
import type { Outcome } from "./google.js";

const BINDING = "openregulars-google-sign-in";

/** Kept in this tab alone, so only the tab that left for Google can finish. */
export function leaveForGoogle(binding: string, storage: Pick<Storage, "setItem"> = window.sessionStorage): void {
  storage.setItem(BINDING, binding);
}

export interface GoogleReturn {
  binding: string;
}

/**
 * Notices that Google just sent this tab back, and forgets it at once: the
 * address is cleaned and the binding removed before anything is asked, so a
 * reload never repeats the sign-in or its outcome.
 */
export function takeGoogleReturn(
  location: Pick<Location, "pathname" | "search" | "hash"> = window.location,
  history: Pick<History, "state" | "replaceState"> = window.history,
  storage: Pick<Storage, "getItem" | "removeItem"> = window.sessionStorage
): GoogleReturn | undefined {
  const query = new URLSearchParams(location.search);
  if (!query.has("google")) return undefined;
  query.delete("google");
  const rest = query.toString();
  history.replaceState(history.state, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
  const binding = storage.getItem(BINDING) ?? "";
  storage.removeItem(BINDING);
  return { binding };
}

export async function finishSignIn(run: SectionProps["run"], { binding }: GoogleReturn): Promise<Outcome> {
  try {
    return await run("finish", { binding }) as Outcome;
  } catch {
    return { ok: false, message: "The sign-in could not be finished. Look below whether Google is connected, and choose Connect if it is not." };
  }
}
