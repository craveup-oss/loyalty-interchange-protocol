import { describe, expect, it } from "vitest";
import { GmailMessageError, buildGmailMessage, encodeGmailRaw } from "@loyalty-interchange/server";

const DATE = new Date("2026-12-01T18:30:05.000Z");
const FROM = { email: "owner@example.test", name: "Corner Bistro" };
const TO = { email: "guest@example.test", name: "Ada Guest" };

function parse(message: string): { headers: Map<string, string>; lines: string[]; body: string } {
  const split = message.indexOf("\r\n\r\n");
  const head = message.slice(0, split);
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r\n[ \t]/g, " ").split("\r\n")) {
    const colon = line.indexOf(":");
    headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  return { headers, lines: head.split("\r\n"), body: message.slice(split + 4) };
}

/** Decodes each encoded-word on its own, as a mail program does, and fails on a split character. */
function decodeWords(value: string): string {
  return value
    .replace(/(\?=)\s+(=\?)/g, "$1$2")
    .replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g, (_match, encoded: string) =>
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encoded, "base64")));
}

function decodeQuotedPrintable(body: string): string {
  const bytes = body.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)));
  return Buffer.from(bytes, "latin1").toString("utf8");
}

describe("building a plain-text message", () => {
  it("writes the required headers with CRLF line endings and no copy recipients", () => {
    const message = buildGmailMessage({ from: FROM, to: TO, subject: "Your table is ready", text: "See you at seven.\nThanks!", date: DATE });
    expect(message.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    const { headers, body } = parse(message);
    expect(headers.get("from")).toBe("\"Corner Bistro\" <owner@example.test>");
    expect(headers.get("to")).toBe("\"Ada Guest\" <guest@example.test>");
    expect(headers.get("subject")).toBe("Your table is ready");
    expect(headers.get("date")).toBe("Tue, 01 Dec 2026 18:30:05 +0000");
    expect(headers.get("mime-version")).toBe("1.0");
    expect(headers.get("content-type")).toBe("text/plain; charset=UTF-8");
    expect(headers.get("content-transfer-encoding")).toBe("7bit");
    expect(body).toBe("See you at seven.\r\nThanks!\r\n");
    expect([...headers.keys()]).not.toEqual(expect.arrayContaining(["bcc", "cc", "list-unsubscribe"]));
    expect(Buffer.from(encodeGmailRaw(message), "base64url").toString("utf8")).toBe(message);
    expect(encodeGmailRaw(message)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("sends to a bare address when there is no name, and escapes quotes in a name", () => {
    const message = buildGmailMessage({
      from: { email: "owner@example.test" }, to: { email: "guest@example.test", name: "Ada \"The\\Regular\" Guest" },
      subject: "Hello", text: "Hi", date: DATE
    });
    const { headers } = parse(message);
    expect(headers.get("from")).toBe("owner@example.test");
    expect(headers.get("to")).toBe("\"Ada \\\"The\\\\Regular\\\" Guest\" <guest@example.test>");
  });

  it("encodes names and subjects that are not plain English, never splitting a character", () => {
    const subject = "Señor Ñandú 🎉 你的桌子已准备好了 — 今晚七点见，欢迎光临我们的小餐馆，期待您的到来 🍜🍷 Schöne Grüße";
    const name = "Zoë Łukasiewicz-Ōtani 山田太郎";
    const message = buildGmailMessage({ from: { email: "owner@example.test", name: "Café Ñandú" }, to: { email: "guest@example.test", name }, subject, text: "ok", date: DATE });
    const { headers, lines } = parse(message);
    for (const line of lines) {
      expect(line.length, line).toBeLessThanOrEqual(78);
      expect(line).toMatch(/^[\x20-\x7e]*$/);
    }
    for (const word of message.match(/=\?[^?]+\?[^?]\?[^?]*\?=/g) ?? []) expect(word.length).toBeLessThanOrEqual(75);
    expect(decodeWords(headers.get("subject")!)).toBe(subject);
    expect(decodeWords(headers.get("to")!)).toBe(`${name} <guest@example.test>`);
    expect(decodeWords(headers.get("from")!)).toBe("Café Ñandú <owner@example.test>");
  });

  it("folds a long plain subject at spaces, and encodes one that cannot be folded or looks encoded", () => {
    const long = "This weekend only: bring a friend and both of you get double points on every order placed before noon";
    const folded = buildGmailMessage({ from: FROM, to: TO, subject: long, text: "ok", date: DATE });
    for (const line of parse(folded).lines) expect(line.length).toBeLessThanOrEqual(78);
    expect(parse(folded).headers.get("subject")).toBe(long);
    expect(folded).not.toContain("=?UTF-8?");

    const unbroken = "x".repeat(120);
    const encoded = buildGmailMessage({ from: FROM, to: TO, subject: unbroken, text: "ok", date: DATE });
    for (const line of parse(encoded).lines) expect(line.length).toBeLessThanOrEqual(78);
    expect(decodeWords(parse(encoded).headers.get("subject")!)).toBe(unbroken);

    const lookalike = "=?UTF-8?B?aGk=?= offer";
    const safe = buildGmailMessage({ from: FROM, to: TO, subject: lookalike, text: "ok", date: DATE });
    expect(decodeWords(parse(safe).headers.get("subject")!)).toBe(lookalike);
  });

  it("uses quoted-printable for text with accents or long lines, keeping every line short", () => {
    const text = [
      "Olá Zoë — obrigado por voltar! 你好 🎉",
      `A long line ${"word ".repeat(40)}ends with a space `,
      "a = b",
      "",
      "tab\there"
    ].join("\n");
    const message = buildGmailMessage({ from: FROM, to: TO, subject: "Hi", text, date: DATE });
    const { headers, body } = parse(message);
    expect(headers.get("content-transfer-encoding")).toBe("quoted-printable");
    for (const line of body.split("\r\n")) {
      expect(line.length, line).toBeLessThanOrEqual(76);
      expect(line).toMatch(/^[\t\x20-\x7e]*$/);
      expect(line).not.toMatch(/[ \t]$/);
    }
    expect(decodeQuotedPrintable(body)).toBe(`${text.replace(/\n/g, "\r\n")}\r\n`);
  });

  it("adds the one-click unsubscribe headers when given a link", () => {
    const url = `https://rewards.example.com/unsubscribe/${"a".repeat(90)}`;
    const { headers, lines } = parse(buildGmailMessage({ from: FROM, to: TO, subject: "Hi", text: "ok", date: DATE, unsubscribeUrl: url }));
    expect(headers.get("list-unsubscribe")).toBe(`<${url}>`);
    expect(headers.get("list-unsubscribe-post")).toBe("List-Unsubscribe=One-Click");
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(998);
  });

  it("refuses anything that could add a header or a second recipient", () => {
    const base = { from: FROM, to: TO, subject: "Hi", text: "ok", date: DATE };
    const refused = [
      { ...base, subject: "Hi\r\nBcc: other@example.test" },
      { ...base, subject: "Hi\nthere" },
      { ...base, subject: "   " },
      { ...base, subject: "x".repeat(999) },
      { ...base, to: { email: "guest@example.test", name: "Ada\r\nBcc: other@example.test" } },
      { ...base, to: { email: "guest@example.test\r\nBcc: other@example.test" } },
      { ...base, to: { email: "guest@example.test, other@example.test" } },
      { ...base, to: { email: "guest@example.test>,<other@example.test" } },
      { ...base, to: { email: "Ada <guest@example.test>" } },
      { ...base, to: { email: "guest" } },
      { ...base, to: { email: "gäst@example.test" } },
      { ...base, to: { email: `${"a".repeat(250)}@example.test` } },
      { ...base, from: { email: "" } },
      { ...base, text: "" },
      { ...base, text: "nul\u0000byte" },
      { ...base, unsubscribeUrl: "https://rewards.example.com/u/x>\r\nBcc: other@example.test" },
      { ...base, unsubscribeUrl: "http://rewards.example.com/u/x" },
      { ...base, unsubscribeUrl: "https://rewards.example.com/u/ü" },
      { ...base, date: new Date("nonsense") }
    ];
    for (const input of refused) {
      expect(() => buildGmailMessage(input), JSON.stringify(input)).toThrowError(GmailMessageError);
    }
    // The message says what is wrong without repeating the address.
    expect(() => buildGmailMessage({ ...base, to: { email: "zzqx" } })).toThrowError(/^(?!.*zzqx).*address/);
  });
});
