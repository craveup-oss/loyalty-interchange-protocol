import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AdminSnapshot } from "../../types.js";
import { SettingsCanEdit } from "../page-context.js";
import type { SectionProps, SectionView } from "../types.js";
import { googleInfo, googleNote, googleStatus, lastTestLine, limitFrom, pageAddress, type GoogleInfo } from "./google.js";
import { GoogleSection, GoogleSide } from "./GoogleSection.js";
import { finishSignIn, leaveForGoogle, takeGoogleReturn } from "./return.js";
import { sendFailure, TestEmailFacts } from "./TestEmail.js";
import { SetupSteps } from "./SetupSteps.js";

const EMAIL = "owner@example.test";
const view = (info: { [Name in keyof GoogleInfo]?: GoogleInfo[Name] | undefined }, more: Partial<SectionView> = {}): SectionView => ({
  values: { client_id: "123-example.apps.googleusercontent.com" },
  secrets: { client_secret: { set: true, last4: "9876" } },
  status: { tone: "on", main: `Connected as ${EMAIL}`, quiet: "Emails to guests are not available yet" },
  info: { state: "connected", email: EMAIL, send_allowed: true, daily_limit: 100, sent_last_day: 0, test_mode: false, ...info },
  ...more
});
const render = (section: SectionView, canEdit = true): string => {
  const props = {
    section, canEdit, save: async () => section, run: async () => undefined,
    secretStorage: { available: true, source: "key_file" }, settings: { revision: 1, can_edit: canEdit, secret_storage: { available: true, source: "key_file" }, sections: { google: section } },
    snapshot: {} as AdminSnapshot, bootstrap: undefined
  } satisfies SectionProps;
  return renderToStaticMarkup(createElement(SettingsCanEdit.Provider, { value: canEdit }, createElement(GoogleSection as FunctionComponent<SectionProps>, props)));
};
const buttons = (html: string): string[] => [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)]
  .map(([, attributes, text]) => `${text!.replace(/<[^>]+>/g, "")}${attributes!.includes("disabled") ? " (off)" : ""}`);

describe("the Google section", () => {
  it("shows a client but no account as one sentence and Connect", () => {
    const html = render(view({ state: "ready_to_connect", email: undefined, send_allowed: false }));
    expect(html).toContain("No account connected");
    expect(buttons(html)).toContain("Connect");
    expect(buttons(html)).not.toContain("Disconnect");
    expect(html).not.toContain("Send a test email");
  });

  it("shows the connected address, its permission and the test email", () => {
    const html = render(view({}));
    expect(html).toContain(`Connected as ${EMAIL}`);
    expect(html).toContain("Send email from this address <small>Allowed</small>");
    expect(buttons(html)).toEqual(expect.arrayContaining(["Disconnect", "Show the test email"]));
    expect(html).toContain(`Saving a different client ID disconnects ${EMAIL}.`);
    expect(html).not.toMatch(/Read mail|replies/);
  });

  it("offers Allow for a missing permission, and no test until then", () => {
    const html = render(view({ send_allowed: false }));
    expect(html).toContain("Not allowed yet");
    expect(html).toContain("aria-label=\"Allow sending email from this address\"");
    expect(buttons(html)).toContain("Show the test email (off)");
  });

  it("keeps the address in view when it has to be connected again", () => {
    const html = render(view({ state: "reconnect_needed" }));
    expect(html).toContain(EMAIL);
    expect(buttons(html)).toEqual(expect.arrayContaining(["Connect again", "Disconnect"]));
  });

  it("says what to do when the saved connection cannot be read", () => {
    const html = render(view({ state: "unreadable" }));
    expect(html).toMatch(/Put the earlier key back/);
    expect(buttons(html)).toContain("Start again");
    expect(buttons(html)).not.toContain("Connect");
  });

  it("lets a viewer look and press nothing", () => {
    for (const state of ["ready_to_connect", "connected", "reconnect_needed", "client_secret_needed", "unreadable"] as const) {
      const html = render(view({ state }), false);
      expect(buttons(html).filter((button) => !button.endsWith("(off)"))).toEqual([]);
      expect([...html.matchAll(/<input[^>]*>/g)].filter(([input]) => !input.includes("disabled"))).toEqual([]);
    }
    const empty = render({ ...view({ state: "not_set_up", email: undefined }), values: {} }, false);
    expect(empty).toContain("An owner or admin can do that here.");
    expect(buttons(empty)).toEqual([]);
  });

  it("says out loud that a stand-in is used, and that guests cannot be emailed", () => {
    expect(render(view({ test_mode: true }))).toContain("No real email is sent.");
    expect(render(view({}))).not.toContain("stand-in");
    expect(renderToStaticMarkup(createElement(GoogleSide))).toContain("Nothing here can send to a guest.");
  });

  it("tells someone who may edit that the client is saved with its own buttons", () => {
    const line = "These two are saved with their own Save buttons.";
    expect(render(view({}))).toContain(line);
    expect(render(view({}), false)).not.toContain(line);
  });

  it("numbers the steps, gives the address its own Copy, and explains nothing without a good address", () => {
    const uri = "http://127.0.0.1:4100/admin/api/v1/connect/google/callback";
    const guide = {
      steps: [{ title: "Create the client", body: [`Add this address exactly: ${uri}`] }],
      other_way: { title: "Another way", intro: "Longer.", steps: [] },
      notes: [{ title: "Note", body: ["Text"] }]
    };
    const html = renderToStaticMarkup(createElement(SetupSteps, { folded: false, prepared: { address: { ok: true, uri }, guide } }));
    expect(html).toContain("<ol class=\"google-steps\"><li>");
    expect(html).toContain(`<code>${uri}</code>`);
    expect(html).toContain("aria-label=\"Copy redirect address\"");
    expect(renderToStaticMarkup(createElement(SetupSteps, { folded: false, prepared: { address: { ok: false, problem: "p", fix: "f" } } }))).toBe("");
  });

  it("shows sender, recipient, subject and text of the test email", () => {
    const html = renderToStaticMarkup(createElement(TestEmailFacts, { email: { id: "1", from: `Bistro <${EMAIL}>`, to: EMAIL, subject: "Test", text: "Hello <b>", fingerprint: "f" } }));
    for (const part of [`Bistro &lt;${EMAIL}&gt;`, `<dd>${EMAIL}</dd>`, "<dd>Test</dd>", "Hello &lt;b&gt;"]) expect(html).toContain(part);
  });
});

describe("the words around the Google section", () => {
  it("has a short note for every state", () => {
    expect(googleNote(view({}))).toBe(EMAIL);
    expect(googleNote(view({ state: "not_set_up" }))).toBe("Not set up");
    expect(googleNote(view({ state: "ready_to_connect" }))).toBe("Ready to connect");
    expect(googleNote(view({ state: "reconnect_needed" }))).toBe("Needs a look");
    expect(googleInfo({ ...view({}), info: undefined } as unknown as SectionView).state).toBe("not_set_up");
  });

  it("tells a sent test from one nobody is sure about", () => {
    const now = new Date(2026, 11, 27, 15, 0);
    const at = new Date(2026, 11, 27, 14, 3).toISOString();
    expect(lastTestLine({ at, state: "sent" }, now)).toBe("Last test email sent today at 2:03 PM");
    expect(lastTestLine({ at, state: "unknown" }, now)).toMatch(/may or may not/);
    expect(googleStatus(view({ last_test: { at, state: "sent" } }), now).quiet).toBe("Last test email sent today at 2:03 PM");
    expect(googleStatus(view({}), now).quiet).toBe("Emails to guests are not available yet");
    expect(sendFailure(new TypeError("Failed to fetch"))).toMatch(/may or may not/);
    expect(sendFailure(new Error("Not today."))).toBe("Not today.");
  });

  it("reads the daily limit as typed", () => {
    expect(limitFrom("")).toBeNull();
    expect(limitFrom(" 1,500 ")).toBe(1500);
    expect(() => limitFrom("many")).toThrow("Enter a whole number.");
  });

  it("knows where Admin is open", () => {
    expect(pageAddress({ origin: "http://127.0.0.1:4100", pathname: "/admin/" })).toBe("http://127.0.0.1:4100");
    expect(pageAddress({ origin: "https://host.example", pathname: "/tenant-a/admin/" })).toBe("https://host.example/tenant-a");
  });
});

describe("coming back from Google", () => {
  const memory = () => {
    const held = new Map<string, string>();
    return { setItem: (key: string, value: string) => { held.set(key, value); }, getItem: (key: string) => held.get(key) ?? null, removeItem: (key: string) => { held.delete(key); }, held };
  };

  it("cleans the address and forgets the binding before anything else", () => {
    const storage = memory();
    leaveForGoogle("binding-1", storage);
    const replaceState = vi.fn();
    const location = { pathname: "/admin/", search: "?section=google&google=back", hash: "" };
    expect(takeGoogleReturn(location, { state: null, replaceState }, storage)).toEqual({ binding: "binding-1" });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/admin/?section=google");
    expect(storage.held.size).toBe(0);
    expect(takeGoogleReturn({ ...location, search: "?section=google" }, { state: null, replaceState }, storage)).toBeUndefined();
  });

  it("asks the server to finish, and always has something to say", async () => {
    const run = vi.fn(async () => ({ ok: true, message: "Connected." }));
    expect(await finishSignIn(run, { binding: "b" })).toEqual({ ok: true, message: "Connected." });
    expect(run).toHaveBeenCalledWith("finish", { binding: "b" });
    expect(await finishSignIn(async () => { throw new Error("boom"); }, { binding: "b" })).toMatchObject({ ok: false });
  });
});
