import type { AboutSettings } from "./about-section.js";
import { SettingsError, type SettingsActionContext } from "./settings-section.js";
import type { UpdateCheck } from "./update-check.js";

const RECHECK_AFTER_MS = 60_000;
const FIRST_CHECK_AFTER_MS = 24 * 60 * 60 * 1_000;
const DAILY_SPACING_MS = 20 * 60 * 60 * 1_000;

type About = SettingsActionContext<AboutSettings>;
type Due = (values: AboutSettings, now: Date) => boolean;
type Checked = { checked: boolean };

/** GitHub is not asked now. Carries what is stored, to say why. */
class NotDue extends Error {
  public constructor(public readonly values: AboutSettings) {
    super("No update check is due");
  }
}

/** Milliseconds since GitHub was last asked: negative when the clock has gone back since. */
function sinceLastAttempt(values: AboutSettings, now: Date): number | undefined {
  const last = values.last_attempt_at === undefined ? Number.NaN : Date.parse(values.last_attempt_at);
  return Number.isNaN(last) ? undefined : now.getTime() - last;
}

/**
 * The automatic check waits until a day after someone who may change settings
 * first opened Settings, where its switch is, so it can be switched off before
 * it has ever run. After that it runs at most once a UTC day and never within
 * 20 hours of the last time GitHub was asked, by it or by the button. A last
 * time in the future means the clock went back: it waits for the clock.
 */
export function dailyCheckDue(values: AboutSettings, now: Date): boolean {
  if (!values.check_daily || values.settings_opened_at === undefined) return false;
  if (!(now.getTime() - Date.parse(values.settings_opened_at) >= FIRST_CHECK_AFTER_MS)) return false;
  const since = sinceLastAttempt(values, now);
  if (since === undefined) return true;
  return since >= DAILY_SPACING_MS && values.last_attempt_at?.slice(0, 10) !== now.toISOString().slice(0, 10);
}

/** The button asks again a minute after the last attempt, whichever way the clock has moved since. */
function pressDue(values: AboutSettings, now: Date): boolean {
  const since = sinceLastAttempt(values, now);
  return since === undefined || Math.abs(since) >= RECHECK_AFTER_MS;
}

function answeredLastTime({ last_attempt_at: last, update_check: found }: AboutSettings): boolean {
  return found !== undefined && last !== undefined && found.checked_at >= last;
}

export interface UpdateCheckOptions {
  /** False when whoever runs the server turned update checks off. */
  allowed: boolean;
  check: () => Promise<UpdateCheck>;
  now: () => Date;
}

/** One request to GitHub at a time serves the button and the automatic check alike. */
class UpdateChecks {
  private readonly options: UpdateCheckOptions;
  private flight: Promise<Checked> | undefined;

  public constructor(options: UpdateCheckOptions) {
    this.options = options;
  }

  /** The "Check for updates" button. */
  public async pressed({ change }: About): Promise<Checked> {
    if (!this.options.allowed) {
      throw new SettingsError("Update checks are switched off on this server.", "update_check_off", 409);
    }
    try {
      return await this.ask(change, pressDue);
    } catch (error) {
      if (!(error instanceof NotDue)) throw error;
      if (answeredLastTime(error.values)) return { checked: false };
      throw new SettingsError(
        "OpenRegulars asked GitHub a moment ago and has no answer. Wait a minute, then try again.",
        "update_check_failed",
        502
      );
    }
  }

  /** The automatic check. It decides for itself whether one is due. */
  public async daily({ change }: About): Promise<Checked> {
    try {
      return await this.ask(change, dailyCheckDue);
    } catch (error) {
      if (error instanceof NotDue) return { checked: false };
      throw error;
    }
  }

  /** Settings was opened by someone who may change it. Only the first time is kept. */
  public async opened({ values, change }: About): Promise<{ first: boolean }> {
    if (values.settings_opened_at) return { first: false };
    const { now } = this.options;
    await change((current) => current.settings_opened_at
      ? current
      : { ...current, settings_opened_at: now().toISOString() });
    return { first: true };
  }

  /** Whoever asks while a request is on its way gets that request's outcome. */
  private ask(change: About["change"], due: Due): Promise<Checked> {
    this.flight ??= this.attempt(change, due).finally(() => { this.flight = undefined; });
    return this.flight;
  }

  private async attempt(change: About["change"], due: Due): Promise<Checked> {
    const { check, now } = this.options;
    // The time is stored before GitHub is asked, so a failure or a second server cannot ask again at once.
    await change((current) => {
      if (!due(current, now())) throw new NotDue(current);
      return { ...current, last_attempt_at: now().toISOString() };
    });
    const found = await check();
    await change((current) => ({ ...current, update_check: found }));
    return { checked: true };
  }
}

export function updateCheckActions(options: UpdateCheckOptions): Record<string, (context: About) => Promise<unknown>> {
  const checks = new UpdateChecks(options);
  return {
    "check-updates": (context) => checks.pressed(context),
    opened: (context) => checks.opened(context),
    // On a server whose operator turned update checks off, the automatic check does not exist.
    ...(options.allowed ? { "daily-check": (context: About) => checks.daily(context) } : {})
  };
}
