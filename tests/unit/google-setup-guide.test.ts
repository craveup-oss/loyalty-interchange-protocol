import { describe, expect, it } from "vitest";
import { gmailSetupGuide } from "@loyalty-interchange/server";

const REDIRECT = "https://rewards.example.com/admin/api/v1/connect/google/callback";

describe("the owner's steps for setting up Gmail", () => {
  const guide = gmailSetupGuide({ redirectUri: REDIRECT });
  const shown = [guide.title, ...guide.intro, ...guide.steps.flatMap((step) => [step.title, ...step.body]), guide.otherWay.title, guide.otherWay.intro,
    ...guide.otherWay.steps.flatMap((step) => [step.title, ...step.body]), ...guide.notes.flatMap((note) => [note.title, ...note.body])].join("\n");

  it("is numbered, complete, and shows the exact address to paste into Google", () => {
    expect(guide.steps.length).toBe(5);
    expect(guide.otherWay.steps.length).toBe(5);
    for (const step of [...guide.steps, ...guide.otherWay.steps]) {
      expect(step.title.length).toBeGreaterThan(5);
      expect(step.body.length).toBeGreaterThan(0);
    }
    expect(shown).toContain(REDIRECT);
    expect(shown).toMatch(/Client ID/);
    expect(shown).toMatch(/Client secret/);
    expect(shown).toMatch(/Gmail API/);
  });

  it("leads with Google's setup for personal use, which needs no weekly reconnect", () => {
    expect(guide.steps[0]!.link!.url).toBe("https://console.cloud.google.com/auth/overview/personal");
    expect(guide.steps[0]!.body.join(" ")).toMatch(/Only the account that does this setup can be connected/);
    for (const steps of [guide.steps, guide.otherWay.steps]) {
      expect(steps.flatMap(({ body }) => body).join(" ")).toContain(REDIRECT);
    }
  });

  it("explains the warning screen, the test-user step and the weekly reconnect", () => {
    expect(shown).toMatch(/has not verified|hasn.t verified/i);
    expect(shown).toMatch(/Test users/);
    expect(shown).toMatch(/7 days/);
    expect(shown).toMatch(/Internal/);
    expect(shown).toMatch(/In production/);
    expect(shown).toMatch(/cannot read/i);
  });

  it("covers reading replies only when that is being set up", () => {
    expect(shown).not.toMatch(/gmail\.readonly|replies/);
    const both = gmailSetupGuide({ redirectUri: REDIRECT, readReplies: true });
    const text = [...both.intro, ...[...both.steps, ...both.otherWay.steps].flatMap(({ body }) => body), ...both.notes.flatMap(({ title, body }) => [title, ...body])].join("\n");
    expect(text).toMatch(/gmail\.readonly/);
    expect(text).toMatch(/replies next to each guest/);
    expect(text).toMatch(/always asks you before it sends/);
    expect(text).toMatch(/never delete/i);
    const reading = both.notes.find(({ title }) => /reading mail/i.test(title))!;
    expect(reading.body.join(" ")).toMatch(/not been able to confirm/);
    expect(reading.unverified?.length).toBeGreaterThan(0);
    expect(both.notes.length).toBe(guide.notes.length + 1);
  });

  it("is written for the owner, without internal words", () => {
    expect(shown).not.toMatch(/\bOAuth\b|refresh token|access token|PKCE|\blip\b|\bLIP\b|endpoint|payload/);
    expect(shown).toContain("OpenRegulars");
  });

  it("records where each claim comes from and says which ones could not be checked", () => {
    const pages = [...guide.steps, ...guide.otherWay.steps, ...guide.notes].flatMap((part) => part.sources);
    expect(pages.length).toBeGreaterThan(8);
    for (const page of pages) expect(page).toMatch(/^https:\/\/(developers|support|knowledge\.workspace)\.google\.com\//);
    const unverified = [...guide.steps, ...guide.otherWay.steps, ...guide.notes].flatMap((part) => part.unverified ?? []);
    expect(unverified.length).toBeGreaterThan(0);
  });

  it("does not promise that publishing the registration ends the weekly reconnect", () => {
    const weekly = guide.notes.find(({ title }) => /7 days/.test(title))!;
    const text = weekly.body.join(" ");
    expect(text).toMatch(/In production/);
    expect(text).toMatch(/not been able to confirm/);
    expect(text).toMatch(/Internal/);
    expect(weekly.unverified?.[0]).toMatch(/In production/);
    expect(text).toMatch(/does not apply to the quick setup or to Internal/);
    // The only thing stated as certain is what Google documents: Testing means 7 days.
    expect(text).not.toMatch(/To stop that, open/);
  });
});
