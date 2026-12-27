/** Runs a change, shows how it went, and says whether it worked. */
export type RunWrite = <T>(action: () => Promise<T>, success: string | ((result: T) => string)) => Promise<boolean>;
