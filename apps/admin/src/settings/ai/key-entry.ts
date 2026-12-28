import { messageOf } from "../../admin-api.js";
import { KEY_CLEARED_BY_SERVICE, keyStep, type Destination } from "./saves.js";

export interface KeyEntryState {
  /** What is typed and not saved. It never holds a saved key. */
  text: string;
  replacing: boolean;
  saving: boolean;
  /** Why the last save of the text now in the field failed, or "". */
  failure: string;
  /** True from a save that worked until the next change. */
  saved: boolean;
}

export const emptyKeyEntry: KeyEntryState = { text: "", replacing: false, saving: false, failure: "", saved: false };

export interface KeyEntryDeps {
  /** The service and address on screen right now. */
  onScreen(): Destination;
  /** Text saves the key for `enteredFor`, null removes it. Rejects with a message the owner can read. */
  save(value: string | null, enteredFor: Destination): Promise<unknown>;
  show(state: KeyEntryState): void;
  /** Why typed text was cleared, or "" when that no longer needs saying. */
  note(text: string): void;
}

export interface KeyEntry {
  type(text: string): void;
  replace(): void;
  cancel(): void;
  /** Save or Enter: the only way typed text is sent. */
  submit(): Promise<void>;
  remove(): Promise<void>;
  /** The service or address on screen may be another one now. */
  screenChanged(): void;
  /** The field is taken off the screen. */
  gone(): void;
  text(): string;
}

/**
 * The API key field's behaviour. Typed text belongs to the service and address on screen
 * when typing began. It is sent only by `submit`, only for those, and it cannot change
 * while its save runs. When the screen shows another service or address, for any reason,
 * the text is cleared and the reason is noted: it is never sent for anything else.
 */
export function createKeyEntry({ onScreen, save, show, note }: KeyEntryDeps): KeyEntry {
  let state = emptyKeyEntry;
  let typedFor: Destination | undefined;
  const set = (next: Partial<KeyEntryState>) => {
    state = { ...state, ...next };
    show(state);
  };

  /** Clears text that no longer belongs to what is on screen. Returns what may be sent, if anything. */
  function current(): { value: string; for: Destination } | undefined {
    const next = keyStep(typedFor, state.text, onScreen());
    if (next.do === "send") return next;
    if (next.do === "clear") {
      typedFor = undefined;
      set({ text: "", failure: "" });
      note(next.note);
    }
    return undefined;
  }

  async function run(value: string | null, enteredFor: Destination): Promise<void> {
    set({ saving: true, failure: "", saved: false });
    try {
      await save(value, enteredFor);
      typedFor = undefined;
      set({ text: "", replacing: false, saving: false, saved: true });
    } catch (cause) {
      // A failure is about the text in the field: nothing is said about text that was cleared meanwhile.
      set({ saving: false, failure: state.text.trim() === "" && value !== null ? "" : messageOf(cause, "Try again.") });
    }
  }

  return {
    type(text) {
      if (state.saving) return;
      if (state.text.trim() === "") {
        typedFor = onScreen();
        note("");
      }
      set({ text, failure: "", saved: false });
    },
    replace: () => set({ replacing: true, saved: false }),
    cancel() {
      if (state.saving) return;
      typedFor = undefined;
      set({ text: "", replacing: false, failure: "" });
    },
    async submit() {
      if (state.saving) return;
      const sending = current();
      if (sending) await run(sending.value, sending.for);
    },
    async remove() {
      if (!state.saving) await run(null, onScreen());
    },
    screenChanged: () => { current(); },
    gone() {
      if (state.text.trim() !== "") note(KEY_CLEARED_BY_SERVICE);
    },
    text: () => state.text
  };
}
