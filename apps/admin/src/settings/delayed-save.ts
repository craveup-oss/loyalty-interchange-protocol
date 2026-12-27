export interface DelayedSave<T> {
  /** Remembers the newest value and saves it once typing has paused. */
  set(value: T): void;
  /** Saves now what is waiting: on leaving the field or the section. */
  flush(): void;
  /** Forgets what is waiting. */
  cancel(): void;
}

export function delayedSave<T>(save: (value: T) => void, delayMs: number): DelayedSave<T> {
  let waiting: { value: T } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = (): void => {
    clearTimeout(timer);
    timer = undefined;
    waiting = undefined;
  };
  const flush = (): void => {
    const next = waiting;
    cancel();
    if (next) save(next.value);
  };
  return {
    set(value) {
      clearTimeout(timer);
      waiting = { value };
      timer = setTimeout(flush, delayMs);
    },
    flush,
    cancel
  };
}
