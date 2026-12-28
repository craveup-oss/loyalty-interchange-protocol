import { GMAIL_DAILY_LIMIT_MAX } from "./google/gmail-rules.js";
import { checkGmailPublicUrl } from "./google/unsubscribe.js";
import type { GoogleSettings } from "./settings-google-stores.js";
import { SettingsError, type SettingsValues } from "./settings-section.js";

const CONTROL = /[\u0000-\u001f\u007f]/;
const CLIENT_ID = /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/;

function line(value: unknown, name: string, longest: number): string {
  if (typeof value !== "string") throw new SettingsError(`Enter the ${name} as text.`);
  const text = value.trim();
  if (CONTROL.test(text)) throw new SettingsError(`Write the ${name} on one line.`);
  if (text.length > longest) throw new SettingsError(`Keep the ${name} under ${longest} characters.`);
  return text;
}

function publicUrl(value: unknown): string {
  const text = line(value, "public address", 300);
  if (!text) return "";
  const checked = checkGmailPublicUrl(text);
  if (!checked.ok) {
    throw new SettingsError("Enter an address that starts with https:// and works from outside the restaurant, such as https://rewards.your-restaurant.com.");
  }
  return checked.base;
}

function dailyLimit(value: unknown): number | "" {
  if (value === null) return "";
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > GMAIL_DAILY_LIMIT_MAX) {
    throw new SettingsError(`Enter a whole number between 1 and ${GMAIL_DAILY_LIMIT_MAX.toLocaleString("en-US")}.`);
  }
  return value;
}

/** The only fields a save may carry. Everything else in the record is the server's. An empty answer clears the field. */
const FIELDS: Record<string, (value: unknown) => string | number> = {
  sender_name: (value) => line(value, "sender name", 100),
  postal_address: (value) => line(value, "postal address", 200),
  public_url: publicUrl,
  daily_limit: dailyLimit
};

export function validateGoogleFields(input: SettingsValues, current: GoogleSettings): GoogleSettings {
  const checked = Object.entries(input).map(([name, value]) => {
    const check = Object.hasOwn(FIELDS, name) ? FIELDS[name] : undefined;
    if (!check) throw new SettingsError("That value cannot be saved here.");
    return [name, check(value)] as const;
  });
  const next = Object.entries({ ...current, ...Object.fromEntries(checked) });
  const cleared = new Set<string>(checked.filter(([, value]) => value === "").map(([name]) => name));
  return Object.fromEntries(next.filter(([name]) => !cleared.has(name)));
}

/** Google's own client IDs all end the same way, which catches a secret pasted into the wrong box. */
export function checkedClientId(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length > 300 || !CLIENT_ID.test(text)) {
    throw new SettingsError("That is not a Google client ID. Copy the one that ends in .apps.googleusercontent.com.");
  }
  return text;
}
