import { delayedSave } from "./delayed-save.js";

export const TEXT_SAVE_AFTER_MS = 700;

/** The field a text autosave drives. Every member is read when used, so it may change between renders. */
export interface TextAutosaveHost {
  /** The value the server has now. */
  saved(): string;
  save(text: string): Promise<unknown>;
  /** Puts text in the field. */
  show(text: string): void;
  /** Says why a save failed, or clears that with "". */
  fail(message: string): void;
  /** Tells the page's save indicator that text is waiting to be sent, and when it has been. */
  report(step: "typing" | "typed"): void;
}

export interface TextAutosave {
  /** The owner changed the text. */
  typed(text: string): void;
  /** The owner left the field or the section: save now what is waiting. */
  leave(): void;
  /** The server has another value: show it, unless the owner is typing. */
  savedChanged(value: string): void;
}

/**
 * Saves shortly after typing stops. If saving fails it says why and goes back
 * to what was saved, unless the owner has typed again by then.
 */
export function textAutosave(host: TextAutosaveHost, delayMs = TEXT_SAVE_AFTER_MS): TextAutosave {
  let typing = false;
  const saver = delayedSave<string>((text) => {
    typing = false;
    if (text !== host.saved()) {
      host.save(text).catch((cause: unknown) => {
        host.fail(cause instanceof Error ? cause.message : "Try again.");
        if (!typing) host.show(host.saved());
      });
    }
    // After the save has started, so the page never says "saved" in between.
    host.report("typed");
  }, delayMs);
  return {
    typed(text) {
      if (!typing) host.report("typing");
      typing = true;
      host.fail("");
      host.show(text);
      saver.set(text);
    },
    leave: () => saver.flush(),
    savedChanged(value) {
      if (!typing) host.show(value);
    }
  };
}
