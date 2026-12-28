import { messageOf } from "../../admin-api.js";
import { noLongerTrue } from "./saves.js";

export interface ListedModel {
  id: string;
  name: string;
}

export type Listed =
  | { phase: "idle" }
  | { phase: "loading" }
  /** `listFor` says which service, address and key the server fetched this list for. */
  | { phase: "loaded"; models: ListedModel[]; listFor: string }
  | { phase: "failed"; message: string };

export type ShownList =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "loaded"; models: ListedModel[] }
  | { phase: "failed"; message: string };

export interface ModelListDeps {
  /**
   * Waits for every save. After a click it first hands over what is typed. Resolves to
   * undefined when the server has what the screen shows, otherwise to the reason it does not.
   */
  settle(clicked: boolean): Promise<string | undefined>;
  /** Asks the server for the list of what is saved at that moment. */
  fetch(): Promise<{ models: ListedModel[]; list_for: string }>;
  show(state: Listed): void;
}

export interface ModelList {
  /** Fetches the list. A click always ends in a list or a message. */
  ask(clicked: boolean): Promise<void>;
  /** The saved service, address or key is now `listFor`. `auto` says whether the list may be fetched without a click. */
  changed(listFor: string, auto: boolean): void;
}

const STALE = "The service, address or key changed while the list was being fetched. Get the list again.";

export function createModelList({ settle, fetch, show }: ModelListDeps): ModelList {
  let asked = 0;
  let state: Listed = { phase: "idle" };
  let clickRunning = false;
  const set = (next: Listed) => {
    state = next;
    show(next);
  };

  async function ask(clicked: boolean): Promise<void> {
    const mine = ++asked;
    clickRunning = clicked;
    set({ phase: "loading" });
    try {
      // The list is for what is saved, so it is not asked for while the screen shows something else.
      const why = await settle(clicked);
      if (mine !== asked) return;
      if (why) {
        set({ phase: "failed", message: `${why} The list was not fetched.` });
        return;
      }
      const { models, list_for: listFor } = await fetch();
      if (mine === asked) set({ phase: "loaded", models, listFor });
    } catch (cause) {
      if (mine === asked) set({ phase: "failed", message: messageOf(cause, "Could not list the models. Try again.") });
    } finally {
      if (mine === asked) clickRunning = false;
    }
  }

  return {
    ask,
    changed(listFor, auto) {
      // A click saves what was typed before it asks, which lands here: its request goes on, and its answer says what it is for.
      if (clickRunning) return;
      if (state.phase === "loaded" && state.listFor === listFor) return;
      asked += 1;
      if (auto) void ask(false);
      else set({ phase: "idle" });
    }
  };
}

/** What may be shown: a list only beside the service, address and key it was fetched for. */
export function shownList(state: Listed, listFor: string, keyHeld: boolean): ShownList {
  if (state.phase === "failed" && noLongerTrue(state.message, keyHeld)) return { phase: "idle" };
  if (state.phase !== "loaded") return state;
  return state.listFor === listFor ? { phase: "loaded", models: state.models } : { phase: "failed", message: STALE };
}

export function modelListHelper(phase: ShownList["phase"], canEdit: boolean): string {
  if (phase === "loaded") return "OpenRegulars picks no model for you. The list is what your service offers right now.";
  return phase === "idle" && canEdit
    ? "OpenRegulars picks no model for you. Get the list from your service, or type a name."
    : "OpenRegulars picks no model for you.";
}
