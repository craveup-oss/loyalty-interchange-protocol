export interface GmailMailbox {
  email: string;
  name?: string;
}

export interface GmailMessageInput {
  from: GmailMailbox;
  /** Exactly one guest. There is no way to add a second recipient or a hidden copy. */
  to: GmailMailbox;
  subject: string;
  text: string;
  date: Date;
  /** Adds the List-Unsubscribe headers, including the one-click form. */
  unsubscribeUrl?: string;
}

/** Says what is wrong with a message in the owner's words. It never repeats a name or an address. */
export class GmailMessageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "GmailMessageError";
  }
}

const MAX_LINE = 78;
const MAX_QUOTED_PRINTABLE_LINE = 76;
/** 39 bytes become 52 base64 characters, so an encoded-word is 64 long and fits after "Subject: ". */
const ENCODED_WORD_BYTES = 39;
const MAX_SUBJECT = 250;
const MAX_NAME = 200;
const CONTROL = /[\u0000-\u001f\u007f]/;
const ASCII_PRINTABLE = /^[\x20-\x7e]*$/;
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Splits on whole characters, so each encoded-word can be decoded on its own. */
function encodedWords(text: string): string[] {
  const chunks: string[] = [];
  let chunk = "";
  let size = 0;
  for (const character of text) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (chunk && size + bytes > ENCODED_WORD_BYTES) {
      chunks.push(chunk);
      chunk = "";
      size = 0;
    }
    chunk += character;
    size += bytes;
  }
  chunks.push(chunk);
  return chunks.map((value) => `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`);
}

/** Joins tokens with single spaces, starting a new line before one that would pass 78 characters. */
function fold(name: string, tokens: readonly string[]): string {
  const lines: string[] = [];
  let line = `${name}:`;
  tokens.forEach((token, index) => {
    if (index > 0 && line.length + 1 + token.length > MAX_LINE) {
      lines.push(line);
      line = ` ${token}`;
    } else {
      line = `${line} ${token}`;
    }
  });
  return [...lines, line].join("\r\n");
}

function longestLine(header: string): number {
  return Math.max(...header.split("\r\n").map((line) => line.length));
}

function subjectHeader(value: string): string {
  const subject = value.trim();
  if (CONTROL.test(subject)) throw new GmailMessageError("The subject must be a single line.");
  if (!subject) throw new GmailMessageError("The message needs a subject.");
  if (subject.length > MAX_SUBJECT) {
    throw new GmailMessageError(`The subject is too long. Keep it under ${MAX_SUBJECT} characters.`);
  }
  if (/^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(subject) && !subject.includes("=?")) {
    const plain = fold("Subject", subject.split(" "));
    if (longestLine(plain) <= MAX_LINE) return plain;
  }
  return fold("Subject", encodedWords(subject));
}

function address(value: string, whose: string): string {
  const [local = ""] = value.split("@");
  if (
    value.length > 254 || local.length > 64 || !ADDRESS.test(value) ||
    local.startsWith(".") || local.endsWith(".") || local.includes("..")
  ) {
    throw new GmailMessageError(`${whose} email address cannot be used. Check it for typing mistakes.`);
  }
  return value;
}

function mailboxHeader(name: string, mailbox: GmailMailbox, whose: string): string {
  const email = address(mailbox.email, whose);
  const display = mailbox.name?.trim() ?? "";
  if (!display) return `${name}: ${email}`;
  if (CONTROL.test(display) || display.length > MAX_NAME) {
    throw new GmailMessageError(`${whose} name cannot be used in an email. Shorten it or remove unusual characters.`);
  }
  if (ASCII_PRINTABLE.test(display) && !display.includes("=?")) {
    const quoted = `"${display.replace(/[\\"]/g, "\\$&")}"`;
    const plain = `${name}: ${quoted} <${email}>`;
    if (plain.length <= MAX_LINE) return plain;
  }
  return fold(name, [...encodedWords(display), `<${email}>`]);
}

function dateHeader(date: Date): string {
  if (Number.isNaN(date.getTime())) throw new GmailMessageError("The message has no valid date.");
  const two = (value: number): string => String(value).padStart(2, "0");
  return `Date: ${DAYS[date.getUTCDay()]}, ${two(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ` +
    `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} +0000`;
}

function unsubscribeHeaders(url: string): string[] {
  if (!/^https:\/\/[\x21-\x7e]+$/.test(url) || /[<>,"]/.test(url) || url.length > 900) {
    throw new GmailMessageError("The unsubscribe link cannot be used. Check the public address of this server in Settings.");
  }
  return [`List-Unsubscribe: <${url}>`, "List-Unsubscribe-Post: List-Unsubscribe=One-Click"];
}

function quotedPrintableLine(line: string): string[] {
  const bytes = Buffer.from(line, "utf8");
  const atoms = [...bytes].map((byte, index) => {
    const trailingSpace = (byte === 0x20 || byte === 0x09) && index === bytes.length - 1;
    const literal = (byte >= 0x21 && byte <= 0x7e && byte !== 0x3d) || byte === 0x20 || byte === 0x09;
    return literal && !trailingSpace ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  });
  const lines: string[] = [];
  let current = "";
  for (const atom of atoms) {
    // One column is kept for the "=" that marks a soft line break.
    if (current.length + atom.length > MAX_QUOTED_PRINTABLE_LINE - 1) {
      lines.push(`${current}=`);
      current = "";
    }
    current += atom;
  }
  return [...lines, current];
}

function body(text: string): { encoding: "7bit" | "quoted-printable"; content: string } {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  if (!text.trim()) throw new GmailMessageError("The message has no text.");
  if (lines.some((line) => CONTROL.test(line.replace(/\t/g, "")))) {
    throw new GmailMessageError("The message text contains characters that cannot be sent. Type it again as plain text.");
  }
  const plain = lines.every((line) => /^[\t\x20-\x7e]*$/.test(line) && line.length <= MAX_LINE);
  return plain
    ? { encoding: "7bit", content: `${lines.join("\r\n")}\r\n` }
    : { encoding: "quoted-printable", content: `${lines.flatMap(quotedPrintableLine).join("\r\n")}\r\n` };
}

/**
 * Builds one plain-text message for one guest. Every header value is checked
 * for line breaks, so no input can add a header or another recipient.
 */
export function buildGmailMessage(input: GmailMessageInput): string {
  const { encoding, content } = body(input.text);
  return [
    mailboxHeader("From", input.from, "The sender's"),
    mailboxHeader("To", input.to, "The guest's"),
    subjectHeader(input.subject),
    dateHeader(input.date),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    `Content-Transfer-Encoding: ${encoding}`,
    ...(input.unsubscribeUrl === undefined ? [] : unsubscribeHeaders(input.unsubscribeUrl)),
    "",
    content
  ].join("\r\n");
}

/** The form the Gmail API takes in its `raw` field. */
export function encodeGmailRaw(message: string): string {
  return Buffer.from(message, "utf8").toString("base64url");
}
