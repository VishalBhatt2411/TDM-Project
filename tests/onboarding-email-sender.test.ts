import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { SmtpEmailSender } from "../apps/api/src/notifications/smtp-email-sender";
import { createOnboardingEmailSender } from "../apps/api/src/onboarding/onboarding-email-sender";
import { OnboardingMailer } from "../apps/api/src/onboarding/onboarding-mailer";

const salesforceDelegate = { send: async () => true };
const tenants = { resolveHost: async () => "platform-org" };
const PLATFORM = { platformHostname: "admin.tdm.example.test" };
const SMTP = { host: "smtp.example.test", port: 465, user: "mailbox@example.test", password: "pw", fromName: "TDM Platform" };

describe("choosing the onboarding email sender", () => {
  test("the platform's SMTP mailbox is used when it is configured, whatever else is set", () => {
    assert.ok(createOnboardingEmailSender(salesforceDelegate, tenants, { ...PLATFORM, organizationId: "pinned-org", smtp: SMTP }) instanceof SmtpEmailSender);
  });

  test("the pinned-Salesforce sender is the fallback when no mailbox is configured", () => {
    assert.ok(createOnboardingEmailSender(salesforceDelegate, tenants, PLATFORM) instanceof OnboardingMailer);
  });
});

describe("the SMTP settings in the environment", () => {
  const BASE = {
    DATABASE_URL: "postgresql://test:test@localhost:5432/test",
    JWT_SECRET: "x".repeat(40),
    ENCRYPTION_KEY: "a".repeat(64),
    WEB_ORIGIN: "https://tenant.example.test",
    TENANT_BASE_DOMAIN: "example.test",
    SF_OAUTH_REDIRECT_URI: "https://tenant.example.test/api/v1/admin/auth/salesforce/callback",
    SF_ONBOARDING_REDIRECT_URI: "https://tenant.example.test/api/v1/onboarding/salesforce/callback",
  };
  const KEYS = [...Object.keys(BASE), "NODE_ENV", ...["USER", "PASSWORD", "HOST", "PORT"].map((s) => `ONBOARDING_SMTP_${s}`), "ONBOARDING_MAIL_FROM_NAME"];
  const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  const envModule = require.resolve("../apps/api/src/common/env");

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    delete require.cache[envModule];
  });

  /** Loads a fresh copy of env.ts under exactly these variables. */
  function load(vars: Record<string, string>) {
    for (const key of KEYS) delete process.env[key];
    Object.assign(process.env, BASE, vars);
    delete require.cache[envModule];
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require("../apps/api/src/common/env") as typeof import("../apps/api/src/common/env")).env;
  }

  test("user and password give a Gmail mailbox by default; neither gives none", () => {
    assert.deepEqual(load({ ONBOARDING_SMTP_USER: "mailbox@example.test", ONBOARDING_SMTP_PASSWORD: "pw" }).onboardingSmtp, {
      host: "smtp.gmail.com",
      port: 465,
      user: "mailbox@example.test",
      password: "pw",
      fromName: "TDM Platform",
    });
    assert.equal(load({}).onboardingSmtp, undefined);
  });

  test("production refuses to boot with only one of the pair", () => {
    assert.throws(() => load({ NODE_ENV: "production", ONBOARDING_SMTP_USER: "mailbox@example.test" }), /ONBOARDING_SMTP_USER and ONBOARDING_SMTP_PASSWORD must be set together/);
    assert.throws(() => load({ NODE_ENV: "production", ONBOARDING_SMTP_PASSWORD: "pw" }), /must be set together/);
  });

  test("outside production a half-configured pair is simply not used", () => {
    assert.equal(load({ ONBOARDING_SMTP_USER: "mailbox@example.test" }).onboardingSmtp, undefined);
  });

  test("a user that is not an address is refused, and the error never prints the password", () => {
    assert.throws(
      () => load({ ONBOARDING_SMTP_USER: "not an address", ONBOARDING_SMTP_PASSWORD: "secret-pw-value" }),
      (error: Error) => /ONBOARDING_SMTP_USER must be the mailbox/.test(error.message) && !error.message.includes("secret-pw-value"),
    );
  });
});
