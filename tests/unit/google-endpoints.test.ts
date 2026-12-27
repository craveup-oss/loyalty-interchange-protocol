import { describe, expect, it } from "vitest";
import {
  GOOGLE_ENDPOINTS,
  GOOGLE_TEST_ACKNOWLEDGEMENT,
  checkGoogleRedirectUri,
  googleEndpointsFromEnvironment,
  resolveGoogleEndpoints
} from "@loyalty-interchange/server";

describe("Google hosts", () => {
  it("uses Google's own hosts unless told otherwise", () => {
    expect(resolveGoogleEndpoints()).toEqual(GOOGLE_ENDPOINTS);
    expect(GOOGLE_ENDPOINTS).toMatchObject({
      authorization: "https://accounts.google.com/o/oauth2/v2/auth",
      token: "https://oauth2.googleapis.com/token",
      revocation: "https://oauth2.googleapis.com/revoke",
      userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
      gmailSend: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      test: false
    });
    expect(googleEndpointsFromEnvironment({})).toEqual(GOOGLE_ENDPOINTS);
    // The acknowledgement alone changes nothing.
    expect(googleEndpointsFromEnvironment({ LIP_GOOGLE_TEST_ACKNOWLEDGEMENT: GOOGLE_TEST_ACKNOWLEDGEMENT })).toEqual(GOOGLE_ENDPOINTS);
  });

  it("points every Google host at a local fake when both test settings are present", () => {
    const endpoints = googleEndpointsFromEnvironment({
      LIP_GOOGLE_TEST_BASE_URL: "http://127.0.0.1:45000",
      LIP_GOOGLE_TEST_ACKNOWLEDGEMENT: GOOGLE_TEST_ACKNOWLEDGEMENT
    });
    expect(endpoints.test).toBe(true);
    for (const key of ["authorization", "token", "revocation", "userinfo", "gmailSend"] as const) {
      expect(endpoints[key].startsWith("http://127.0.0.1:45000/")).toBe(true);
    }
    expect(resolveGoogleEndpoints({ testBaseUrl: "http://[::1]:45000/", acknowledgement: GOOGLE_TEST_ACKNOWLEDGEMENT }).token)
      .toBe("http://[::1]:45000/token");
    expect(resolveGoogleEndpoints({ testBaseUrl: "http://localhost:45000", acknowledgement: GOOGLE_TEST_ACKNOWLEDGEMENT }).test)
      .toBe(true);
  });

  it("refuses the test setting instead of quietly sending real mail or sending secrets elsewhere", () => {
    const refused = [
      { testBaseUrl: "http://127.0.0.1:45000" },
      { testBaseUrl: "http://127.0.0.1:45000", acknowledgement: "yes" },
      { testBaseUrl: "https://google.example.test", acknowledgement: GOOGLE_TEST_ACKNOWLEDGEMENT },
      { testBaseUrl: "http://10.0.0.5:45000", acknowledgement: GOOGLE_TEST_ACKNOWLEDGEMENT },
      { testBaseUrl: "http://127.0.0.1.example.test:45000", acknowledgement: GOOGLE_TEST_ACKNOWLEDGEMENT },
      { testBaseUrl: "http://user@127.0.0.1:45000", acknowledgement: GOOGLE_TEST_ACKNOWLEDGEMENT },
      { testBaseUrl: "http://127.0.0.1:45000/path", acknowledgement: GOOGLE_TEST_ACKNOWLEDGEMENT },
      { testBaseUrl: "http://127.0.0.1", acknowledgement: GOOGLE_TEST_ACKNOWLEDGEMENT },
      { testBaseUrl: "not a url", acknowledgement: GOOGLE_TEST_ACKNOWLEDGEMENT }
    ];
    for (const input of refused) {
      expect(() => resolveGoogleEndpoints(input), JSON.stringify(input)).toThrowError(/LIP_GOOGLE_TEST_BASE_URL/);
    }
  });
});

describe("the address Google sends the owner back to", () => {
  it("accepts HTTPS on a domain name and loopback addresses", () => {
    for (const uri of [
      "https://rewards.example.com/admin/api/v1/connect/google/callback",
      "http://localhost:8080/admin/api/v1/connect/google/callback",
      "http://127.0.0.1:8080/admin/api/v1/connect/google/callback",
      "http://[::1]:8080/admin/api/v1/connect/google/callback",
      "https://localhost/admin/api/v1/connect/google/callback"
    ]) {
      expect(checkGoogleRedirectUri(uri), uri).toEqual({ ok: true, uri });
    }
  });

  it("explains what to fix for an address Google would refuse", () => {
    const cases: Array<[string, RegExp]> = [
      ["http://rewards.example.com/admin/api/v1/connect/google/callback", /https/i],
      ["https://203.0.113.10/admin/api/v1/connect/google/callback", /domain name/i],
      ["http://192.168.1.20:3000/admin/api/v1/connect/google/callback", /domain name/i],
      ["https://[2001:db8::1]/admin/api/v1/connect/google/callback", /domain name/i],
      ["https://rewards.local/admin/api/v1/connect/google/callback", /public/i],
      ["https://rewards/admin/api/v1/connect/google/callback", /public/i],
      ["https://owner@rewards.example.com/admin/api/v1/connect/google/callback", /user name/i],
      ["https://rewards.example.com/admin/api/v1/connect/google/callback#done", /#/],
      ["https://rewards.example.com/admin/../google/callback", /\.\./],
      ["https://rewards.example.com/admin/%2e%2e/callback", /\.\./],
      ["https://*.example.com/admin/api/v1/connect/google/callback", /\*/],
      ["ftp://rewards.example.com/callback", /https/i],
      ["rewards.example.com/callback", /full address/i],
      ["", /full address/i]
    ];
    for (const [uri, expected] of cases) {
      const result = checkGoogleRedirectUri(uri);
      expect(result.ok, uri).toBe(false);
      if (!result.ok) {
        expect(`${result.problem} ${result.fix}`, uri).toMatch(expected);
        expect(result.fix.length, uri).toBeGreaterThan(10);
      }
    }
  });
});
