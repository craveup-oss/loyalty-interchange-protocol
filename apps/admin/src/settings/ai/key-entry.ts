import { messageOf } from "../../admin-api.js";
import { keyIsHeld, type KeyState } from "./ai.js";
import { KEY_CLEARED_BY_SERVICE, keyStep, unsavedKeyField, type Destination, type Destinations, type SaveQueue } from "./saves.js";

export interface KeyEntryState {
  /** What is typed and not saved. It never holds a saved key. */
  text: string;
  replacing: boolean;
  saving: boolean;
  /** Why the last save of the text now in the field failed, or "". */
  failure: string;
  /** Set when the answer to the last save or removal never arrived: what it may have done already. */
  unsure: "" | "saved" | "removed";
  /** True from a save that worked until the next change. */
  saved: boolean;
}

export const emptyKeyEntry: KeyEntryState = { text: "", replacing: false, saving: false, failure: "", unsure: "", saved: false };

/**
 * Whether the input is on screen. Always while it holds unsaved text, whatever key is saved
 * underneath: the page's label and the list and Test guard read the same text, so what blocks
 * them can always be seen, saved or cancelled.
 */
export function keyInputShown(mode: KeyState["mode"], state: KeyEntryState): boolean {
  return keyIsHeld(state.text) || mode === "enter" || (mode === "saved" && state.replacing);
}

/** fetch rejects with a TypeError when no answer came back, and a cut-off answer cannot be read. */
const answerLost = (cause: unknown): boolean => cause instanceof TypeError || cause instanceof SyntaxError;

export interface KeyEntryDeps {
  /** The service and address on screen right now. */
  onScreen(): Destination;
  /** Text saves the key for `enteredFor`, null removes it. Rejects with a message the owner can read. */
  save(value: string | null, enteredFor: Destination): Promise<unknown>;
  show(state: KeyEntryState): void;
  /** Why typed text was cleared, or "" when that no longer needs saying. */
  note(text: string): void;
  /** Told after every change whether unsaved text is in the field: the page's label and the list and Test messages follow it. */
  held(holding: boolean): void;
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
  /**
   * The field is taken off the screen, which is what choosing another service does. Typed text
   * goes with it, and the reason is noted for the field that takes its place.
   */
  gone(): void;
  text(): string;
}

/**
 * The API key field's behaviour. Typed text belongs to the service and address on screen
 * when typing began. It is sent only by `submit`, only for those, and it cannot change
 * while its save runs. When the screen shows another service or address, for any reason,
 * the text is cleared and the reason is noted: it is never sent for anything else.
 */
export function createKeyEntry({ onScreen, save, show, note, held }: KeyEntryDeps): KeyEntry {
  let state = emptyKeyEntry;
  let typedFor: Destination | undefined;
  const set = (next: Partial<KeyEntryState>) => {
    state = { ...state, ...next };
    show(state);
    held(keyIsHeld(state.text));
  };

  /** Clears text that no longer belongs to what is on screen. Returns what may be sent, if anything. */
  function current(): { value: string; for: Destination } | undefined {
    const next = keyStep(typedFor, state.text, onScreen());
    if (next.do === "send") return next;
    if (next.do === "clear") {
      typedFor = undefined;
      set({ text: "", failure: "", unsure: "" });
      note(next.note);
    }
    return undefined;
  }

  async function run(value: string | null, enteredFor: Destination): Promise<void> {
    set({ saving: true, failure: "", unsure: "", saved: false });
    try {
      await save(value, enteredFor);
      typedFor = undefined;
      set({ text: "", replacing: false, saving: false, saved: true });
    } catch (cause) {
      // A failure is about the text in the field: nothing is said about text that was cleared meanwhile.
      if (value !== null && !keyIsHeld(state.text)) set({ saving: false });
      else if (answerLost(cause)) set({ saving: false, unsure: value === null ? "removed" : "saved" });
      else set({ saving: false, failure: messageOf(cause, "Try again.") });
    }
  }

  return {
    type(text) {
      if (state.saving) return;
      if (state.text.trim() === "") {
        typedFor = onScreen();
        note("");
      }
      set({ text, failure: "", unsure: "", saved: false });
    },
    replace: () => set({ replacing: true, failure: "", unsure: "", saved: false }),
    cancel() {
      if (state.saving) return;
      typedFor = undefined;
      set({ text: "", replacing: false, failure: "", unsure: "" });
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
      if (keyIsHeld(state.text)) note(KEY_CLEARED_BY_SERVICE);
      // The text goes too, so a save still running cannot report it as held when it ends.
      typedFor = undefined;
      set({ text: "", failure: "", unsure: "" });
    },
    text: () => state.text
  };
}

/**
 * Puts the field on the page: the list, the test and the sample do not run while it holds
 * unsaved text, and it hears when the screen shows another service or address. Returns how to leave.
 */
export function wireKeyEntry(entry: KeyEntry, queue: SaveQueue, destinations: Destinations): () => void {
  const leaveQueue = queue.register(unsavedKeyField(entry.text));
  const stopListening = destinations.subscribe(entry.screenChanged);
  return () => {
    leaveQueue();
    stopListening();
    entry.gone();
  };
}

/**
 * Everything the input does. There is no handler for leaving the field on purpose: only
 * Save or Enter sends the key. Read-only and not disabled while its save runs, so it keeps
 * focus and stays readable to assistive technology.
 */
export function keyInputProps(entry: KeyEntry, state: KeyEntryState): { onChange(event: { target: { value: string } }): void; readOnly: boolean; value: string } {
  return { onChange: (event) => entry.type(event.target.value), readOnly: state.saving, value: state.text };
}
