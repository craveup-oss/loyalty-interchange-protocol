import { createHash, randomUUID } from "node:crypto";
import type { GoogleConnection } from "./google/connection.js";
import { NOT_ACCEPTED, REFUSED, SLOW_DOWN, UNREACHABLE } from "./google/gmail-errors.js";
import { requestGmailSend, type GmailRequestResult } from "./google/gmail-request.js";
import { GMAIL_DAY_MS, GMAIL_SENDING_NOT_ALLOWED, gmailLimits } from "./google/gmail-rules.js";
import { GoogleConnectorError } from "./google/interfaces.js";
import { GmailMessageError, buildGmailMessage, encodeGmailRaw } from "./google/mime.js";
import { googlePermissionsIn } from "./google/permissions.js";
import type { GoogleSectionStore, GoogleSettings, GoogleTestEmail } from "./settings-google-stores.js";
import { testsInLastDay } from "./settings-google-view.js";
import { SettingsError } from "./settings-section.js";

export interface GoogleTestDeps {
  connection: GoogleConnection;
  store: GoogleSectionStore;
  fetch: typeof globalThis.fetch;
  now: () => number;
}

/** Everything the owner sees before confirming. */
export interface GoogleTestPreview {
  id: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  fingerprint: string;
}

interface Message {
  email: string;
  name: string | undefined;
  subject: string;
  text: string;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TIMEOUT_MS = 20_000;
const CHANGED = "Something in these settings changed since you looked, so nothing was sent. Look at the email again.";
const ALREADY = "This test email was already sent or is on its way. Look in the inbox before sending another.";
const MAYBE = "Google may or may not have sent this email. Look in the inbox and the Sent folder. It will not be sent again by itself.";
/** The library's sentences speak of guests and of trying again. Neither is true for a test. */
const FAILURES: Record<string, string> = {
  [UNREACHABLE]: "Google could not be reached, so nothing was sent. Try again in a few minutes.",
  [SLOW_DOWN]: "Google asked OpenRegulars to slow down, so nothing was sent. Wait a while before you send another test.",
  [REFUSED]: "Google refused to send from this account, so nothing was sent. Check in Google Cloud that the Gmail API is turned on for the same project.",
  [NOT_ACCEPTED]: "Google did not accept this email, so nothing was sent. Check the sender name."
};

function compose(values: GoogleSettings): Message {
  const { connection, sender_name: name, postal_address: postal } = values;
  if (!connection) throw new GoogleConnectorError("setup_incomplete", "No mail account is connected, so nothing was sent.", 409);
  if (!googlePermissionsIn(connection.scopes).send_mail) throw new GoogleConnectorError("permission_missing", GMAIL_SENDING_NOT_ALLOWED, 409);
  const ending = [name, postal].filter(Boolean);
  return {
    email: connection.email,
    name,
    subject: "Test email from OpenRegulars",
    text: [
      `This is a test. It shows that OpenRegulars can send email from ${connection.email}.`,
      "It was sent only to you.",
      ...(ending.length > 0 ? ["", "-- ", ...ending] : [])
    ].join("\n")
  };
}

const fingerprint = (message: Message): string => createHash("sha256").update(JSON.stringify(message)).digest("hex");

function checkLimit(values: GoogleSettings, now: number): void {
  const { dailyLimit } = gmailLimits(values);
  if (testsInLastDay(values.tests, now) >= dailyLimit) {
    throw new SettingsError(`The daily limit of ${dailyLimit} is reached, so nothing was sent. Try again tomorrow or raise the limit.`, "daily_limit", 409);
  }
}

/** The email as Google takes it, or a sentence about why it cannot be made. */
function rawEmail(message: Message, now: number): string {
  const mailbox = { email: message.email, ...(message.name ? { name: message.name } : {}) };
  try {
    return encodeGmailRaw(buildGmailMessage({
      from: mailbox, to: { email: message.email }, subject: message.subject, text: message.text, date: new Date(now)
    }));
  } catch (error) {
    if (!(error instanceof GmailMessageError)) throw error;
    // Checked here because its own sentence asks to correct a typing mistake, and nobody typed this address.
    const reason = /^[\x21-\x7e]+$/.test(message.email)
      ? error.message
      : `${message.email} has letters or signs that OpenRegulars cannot send email from yet.`;
    throw new SettingsError(`${reason} Nothing was sent.`, "cannot_be_sent", 409);
  }
}

/**
 * Access for this address. Another server may have switched accounts while this
 * one still held access for the earlier address, so that is dropped once.
 */
async function accessFor(connection: GoogleConnection, email: string): Promise<string> {
  const held = await connection.accessToken();
  if (connection.isConnectedAs(email, held)) return held;
  connection.forgetAccessToken(held);
  const token = await connection.accessToken();
  if (!connection.isConnectedAs(email, token)) throw new SettingsError(CHANGED, "changed", 409);
  return token;
}

/** Sends nothing. Google is asked for access here, so an ended connection shows before the owner confirms. */
export async function previewGoogleTest({ connection, store, now }: GoogleTestDeps): Promise<GoogleTestPreview> {
  await connection.accessToken();
  const values = await store.values();
  const message = compose(values);
  checkLimit(values, now());
  rawEmail(message, now());
  return {
    id: randomUUID(),
    from: message.name ? `${message.name} <${message.email}>` : message.email,
    to: message.email,
    subject: message.subject,
    text: message.text,
    fingerprint: fingerprint(message)
  };
}

/**
 * Writes the attempt down before Google is asked, on the latest stored record.
 * In that one step it is also decided whether this is still the email that was
 * shown, still allowed today, and not sent before.
 */
async function reserve({ store, now }: GoogleTestDeps, id: string, shown: string): Promise<Message> {
  let message: Message | undefined;
  await store.change(({ values }) => {
    const at = now();
    const tests = values.tests ?? [];
    if (tests.some((test) => test.id === id)) throw new SettingsError(ALREADY, "already_sent", 409);
    if (values.connection?.state !== "connected") throw new SettingsError(CHANGED, "changed", 409);
    message = compose(values);
    if (fingerprint(message) !== shown) throw new SettingsError(CHANGED, "changed", 409);
    checkLimit(values, at);
    const kept = tests.filter((test) => Date.parse(test.at) > at - GMAIL_DAY_MS);
    const attempt: GoogleTestEmail = { id, at: new Date(at).toISOString(), state: "sending" };
    return { values: { ...values, tests: [...kept, attempt] } };
  });
  return message!;
}

async function settle({ store }: GoogleTestDeps, id: string, outcome: "sent" | "unknown" | "not_sent"): Promise<void> {
  try {
    await store.change(({ values }) => ({
      values: {
        ...values,
        tests: (values.tests ?? []).flatMap((test) => test.id !== id ? [test] : outcome === "not_sent" ? [] : [{ ...test, state: outcome }])
      }
    }));
  } catch {
    // The attempt stays "sending", which is shown as "may have gone out" and still counts.
    console.error("[lip] The outcome of a Google test email could not be saved");
  }
}

async function request({ connection, fetch }: GoogleTestDeps, message: Message, raw: string): Promise<GmailRequestResult> {
  const attempt = async (): Promise<{ token: string; result: GmailRequestResult }> => {
    const token = await accessFor(connection, message.email);
    return { token, result: await requestGmailSend({ fetch, url: connection.endpoints.gmailSend, token, raw, timeoutMs: TIMEOUT_MS }) };
  };
  const first = await attempt();
  if (!first.result.unauthorized) return first.result;
  // Google answered that the access had run out, so it did not take the email.
  connection.forgetAccessToken(first.token);
  return (await attempt()).result;
}

/** Sends the email that was shown, once. Resolves to what to tell the owner. */
export async function sendGoogleTest(deps: GoogleTestDeps, input: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const { id, fingerprint: shown } = input;
  if (typeof id !== "string" || !UUID.test(id) || typeof shown !== "string") throw new SettingsError("Look at the test email first, then send it.");
  const message = await reserve(deps, id, shown);
  let result: GmailRequestResult;
  try {
    result = await request(deps, message, rawEmail(message, deps.now()));
  } catch (error) {
    // Thrown only while no request was under way, so the email did not go out.
    await settle(deps, id, "not_sent");
    throw error;
  }
  const { kind } = result.outcome;
  await settle(deps, id, kind === "sent" ? "sent" : kind === "unknown" ? "unknown" : "not_sent");
  if (kind === "sent") return { ok: true, message: `Sent to ${message.email}. Look in that inbox.` };
  if (kind === "unknown") return { ok: false, message: MAYBE };
  return { ok: false, message: FAILURES[result.failure ?? NOT_ACCEPTED] ?? FAILURES[NOT_ACCEPTED]! };
}
