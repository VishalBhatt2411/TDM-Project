import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { emailsMatch } from "../apps/api/src/onboarding/contact-email";
import { resolveSetupStep, type SetupStep } from "../apps/api/src/onboarding/setup-step";

type StepInput = Parameters<typeof resolveSetupStep>[0];

describe("resolveSetupStep", () => {
  const KEY = "3MVG9-consumer-key-0000";
  const table: { name: string; org: StepInput; step: SetupStep }[] = [
    { name: "no stored key", org: { sfConsumerKey: null, hasConsumerSecret: false, connectionStatus: "pending" }, step: "credentials" },
    { name: "a key but no secret", org: { sfConsumerKey: KEY, hasConsumerSecret: false, connectionStatus: "pending" }, step: "credentials" },
    { name: "a secret but no key", org: { sfConsumerKey: null, hasConsumerSecret: true, connectionStatus: "pending" }, step: "credentials" },
    { name: "credentials saved, not yet authorized", org: { sfConsumerKey: KEY, hasConsumerSecret: true, connectionStatus: "pending" }, step: "credentials" },
    { name: "credentials saved, authorization failed", org: { sfConsumerKey: KEY, hasConsumerSecret: true, connectionStatus: "error" }, step: "connecting" },
    { name: "credentials saved, connected", org: { sfConsumerKey: KEY, hasConsumerSecret: true, connectionStatus: "connected" }, step: "connecting" },
    // Without credentials the earlier step wins, whatever the stale status says: the person has nothing to authorize with.
    { name: "no credentials but an error status", org: { sfConsumerKey: null, hasConsumerSecret: false, connectionStatus: "error" }, step: "credentials" },
  ];

  for (const { name, org, step } of table) {
    test(`${name} -> ${step}`, () => {
      assert.equal(resolveSetupStep(org), step);
    });
  }
});

describe("emailsMatch", () => {
  test("matches the same address", () => {
    assert.equal(emailsMatch("jane.doe@example.com", "jane.doe@example.com"), true);
  });

  test("ignores case on either side", () => {
    assert.equal(emailsMatch("jane.doe@example.com", "Jane.Doe@EXAMPLE.com"), true);
    assert.equal(emailsMatch("Jane.Doe@Example.com", "jane.doe@example.com"), true);
  });

  test("ignores surrounding whitespace on either side", () => {
    assert.equal(emailsMatch("jane.doe@example.com", "  jane.doe@example.com\t"), true);
    assert.equal(emailsMatch(" jane.doe@example.com\n", "jane.doe@example.com"), true);
  });

  test("treats Unicode compatibility forms as the same address (NFKC)", () => {
    // U+FF01..U+FF5E are the full-width twins of printable ASCII; U+FB01 is the "fi" ligature; U+00A0 a no-break space.
    const fullWidth = (text: string) => text.replace(/[!-~]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0));
    assert.equal(emailsMatch("jane.doe@example.com", fullWidth("jane.doe@example.com")), true);
    assert.equal(emailsMatch("finance@example.com", "\ufb01nance@example.com"), true);
    assert.equal(emailsMatch("jane.doe@example.com", "jane.doe@example.com\u00a0"), true);
  });

  test("does not match a different address, even a similar one", () => {
    assert.equal(emailsMatch("jane.doe@example.com", "jane.doe@example.org"), false);
    assert.equal(emailsMatch("jane.doe@example.com", "jane.doe+news@example.com"), false);
    assert.equal(emailsMatch("jane.doe@example.com", "jane@example.com"), false);
    assert.equal(emailsMatch("jane.doe@example.com", "jane doe@example.com"), false);
  });

  test("never matches when no address is stored", () => {
    assert.equal(emailsMatch(null, "jane.doe@example.com"), false);
    assert.equal(emailsMatch(undefined, "jane.doe@example.com"), false);
    assert.equal(emailsMatch("", "jane.doe@example.com"), false);
  });

  test("never matches a blank stored address against a blank typed one", () => {
    assert.equal(emailsMatch("", ""), false);
    assert.equal(emailsMatch("   ", "  "), false);
    assert.equal(emailsMatch(null, ""), false);
  });
});
