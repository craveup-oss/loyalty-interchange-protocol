import { describe, expect, it } from "vitest";
import { sectionStatus, type SecretFact, type SectionFacts } from "@loyalty-interchange/server";

const on: SectionFacts = { on: true, main: "Sending from hello@example.test", quiet: "42 sent this month" };
const off: SectionFacts = { on: false, main: "Not connected", quiet: "Connect it to send receipts" };
const apiKey = (state: SecretFact["state"], required = true): SecretFact =>
  ({ label: "API key", required, state });

describe("settings status", () => {
  it("is on with the section's own two lines when everything works", () => {
    expect(sectionStatus({ facts: on, secrets: [apiKey({ set: true, last4: "9876" })] })).toEqual({
      tone: "on",
      main: "Sending from hello@example.test",
      quiet: "42 sent this month"
    });
  });

  it("is off without a problem when the owner has not switched it on", () => {
    expect(sectionStatus({ facts: off, secrets: [apiKey({ set: false })] })).toEqual({
      tone: "off",
      main: "Not connected",
      quiet: "Connect it to send receipts"
    });
  });

  it("leaves the quiet line out when the section has none", () => {
    expect(sectionStatus({ facts: { on: true, main: "Ready" } })).toEqual({ tone: "on", main: "Ready" });
  });

  it("asks for attention without a problem when there is something worth a look", () => {
    expect(sectionStatus({
      facts: { on: true, main: "OpenRegulars 0.3.2", quiet: "Checked for updates", notice: "Version 0.4.0 is available" }
    })).toEqual({
      tone: "attention",
      main: "OpenRegulars 0.3.2",
      quiet: "Version 0.4.0 is available"
    });
  });

  it("reports the section's own problem with its one fix", () => {
    const problem = { message: "The last message could not be sent.", fix: "Check the sending address." };

    expect(sectionStatus({ facts: { ...on, problem } })).toEqual({
      tone: "attention",
      main: "Sending from hello@example.test",
      quiet: "42 sent this month",
      problem
    });
  });

  it("asks for a saved value again when it can no longer be read", () => {
    const status = sectionStatus({
      facts: on,
      secrets: [apiKey({ set: false, unreadable: true })],
      secretStorage: { available: true }
    });

    expect(status).toEqual({
      tone: "attention",
      main: "The API key needs to be entered again",
      quiet: "42 sent this month",
      problem: {
        message: "OpenRegulars can no longer read the saved API key.",
        fix: "Enter the API key again."
      }
    });
  });

  it("asks for an unreadable value again even when the section is off or the value is optional", () => {
    expect(sectionStatus({ facts: off, secrets: [apiKey({ set: false, unreadable: true }, false)] }).problem)
      .toEqual({
        message: "OpenRegulars can no longer read the saved API key.",
        fix: "Enter the API key again."
      });
  });

  it("points at the server's secret key when that is why a value cannot be read", () => {
    const status = sectionStatus({
      facts: on,
      secrets: [apiKey({ set: false, unreadable: true })],
      secretStorage: { available: false, message: "Ask whoever installed OpenRegulars to set LIP_SECRET_KEY." }
    });

    expect(status.tone).toBe("attention");
    expect(status.main).toBe("The saved API key cannot be read");
    expect(status.problem).toEqual({
      message: "OpenRegulars cannot read the saved API key because its secret key is not available.",
      fix: "Ask whoever installed OpenRegulars to set LIP_SECRET_KEY."
    });
  });

  it("puts an unreadable value ahead of every other problem", () => {
    const status = sectionStatus({
      facts: { ...on, problem: { message: "Something else.", fix: "Do something else." } },
      secrets: [apiKey({ set: true, last4: "9876" }), { label: "password", required: true, state: { set: false, unreadable: true } }]
    });

    expect(status.problem?.fix).toBe("Enter the password again.");
  });

  it("reports a missing value that a switched-on section needs", () => {
    expect(sectionStatus({ facts: on, secrets: [apiKey({ set: false })] })).toEqual({
      tone: "attention",
      main: "The API key is missing",
      quiet: "42 sent this month",
      problem: { message: "The API key is missing.", fix: "Add the API key." }
    });
  });

  it("says how to make saving work when a needed value is missing and nothing can be saved", () => {
    const status = sectionStatus({
      facts: on,
      secrets: [apiKey({ set: false })],
      secretStorage: { available: false, message: "Ask whoever installed OpenRegulars to set LIP_SECRET_KEY." }
    });

    expect(status.problem).toEqual({
      message: "The API key is missing.",
      fix: "Ask whoever installed OpenRegulars to set LIP_SECRET_KEY."
    });
  });

  it("does not mind a missing optional value, or a missing value while off", () => {
    expect(sectionStatus({ facts: on, secrets: [apiKey({ set: false }, false)] }).tone).toBe("on");
    expect(sectionStatus({ facts: off, secrets: [apiKey({ set: false })] }).tone).toBe("off");
  });

  it("puts the section's own problem ahead of a missing value", () => {
    const problem = { message: "The account was closed.", fix: "Connect another account." };

    expect(sectionStatus({ facts: { ...on, problem }, secrets: [apiKey({ set: false })] }).problem)
      .toEqual(problem);
  });
});
