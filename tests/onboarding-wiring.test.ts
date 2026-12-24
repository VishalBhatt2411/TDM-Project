import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import type { EmailMessage } from "../apps/api/src/notifications/email-sender";
import { TenantContext } from "../apps/api/src/tenancy/tenant-context";

// The onboarding module reads the validated process environment when it is first imported, so give it a throwaway
// one for the import and take it back out so no other test file sees these values.
const TEST_ENV = {
  DATABASE_URL: "postgresql://test:test@localhost:5432/test",
  JWT_SECRET: "x".repeat(40),
  ENCRYPTION_KEY: "a".repeat(64),
  WEB_ORIGIN: "http://localhost:5173",
};

let OnboardingService: typeof import("../apps/api/src/onboarding/onboarding.service").OnboardingService;
let OnboardingModule: typeof import("../apps/api/src/onboarding/onboarding.module").OnboardingModule;
let OnboardingController: typeof import("../apps/api/src/onboarding/onboarding.controller").OnboardingController;
let ONBOARDING_EMAIL_SENDER: typeof import("../apps/api/src/onboarding/onboarding-mailer").ONBOARDING_EMAIL_SENDER;
let OnboardingMailer: typeof import("../apps/api/src/onboarding/onboarding-mailer").OnboardingMailer;
let EMAIL_SENDER: typeof import("../apps/api/src/notifications/email-sender").EMAIL_SENDER;
let TenantResolverService: typeof import("../apps/api/src/tenancy/tenant-resolver.service").TenantResolverService;

before(() => {
  const added = Object.entries(TEST_ENV).filter(([key]) => process.env[key] === undefined);
  for (const [key, value] of added) process.env[key] = value;
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    ({ OnboardingService } = require("../apps/api/src/onboarding/onboarding.service"));
    ({ OnboardingModule } = require("../apps/api/src/onboarding/onboarding.module"));
    ({ OnboardingController } = require("../apps/api/src/onboarding/onboarding.controller"));
    ({ ONBOARDING_EMAIL_SENDER, OnboardingMailer } = require("../apps/api/src/onboarding/onboarding-mailer"));
    ({ EMAIL_SENDER } = require("../apps/api/src/notifications/email-sender"));
    ({ TenantResolverService } = require("../apps/api/src/tenancy/tenant-resolver.service"));
    /* eslint-enable @typescript-eslint/no-require-imports */
  } finally {
    for (const [key] of added) delete process.env[key];
  }
});

interface FactoryProvider {
  provide: unknown;
  inject: unknown[];
  useFactory: (...dependencies: unknown[]) => unknown;
}

const MESSAGE: EmailMessage = { to: "jane.doe@example.com", subject: "Subject", html: "<p>Body</p>", plainText: "Body" };

describe("onboarding wiring", () => {
  test("the service takes its email sender from ONBOARDING_EMAIL_SENDER, not the request-tenant EMAIL_SENDER", () => {
    const params: { index: number; param: unknown }[] = Reflect.getMetadata("self:paramtypes", OnboardingService);

    assert.equal(params.find((entry) => entry.index === 6)?.param, ONBOARDING_EMAIL_SENDER);
    assert.ok(!params.some((entry) => entry.param === EMAIL_SENDER), "no parameter asks for EMAIL_SENDER");
  });

  test("the module provides ONBOARDING_EMAIL_SENDER as an OnboardingMailer over EMAIL_SENDER and the tenant resolver", async () => {
    const providers: unknown[] = Reflect.getMetadata("providers", OnboardingModule);
    const provider = providers.find((entry): entry is FactoryProvider => (entry as FactoryProvider).provide === ONBOARDING_EMAIL_SENDER);
    assert.ok(provider, "the module declares the provider");
    assert.deepEqual(provider.inject, [EMAIL_SENDER, TenantResolverService]);

    const reached: (string | undefined)[] = [];
    const delegate = {
      send: async () => {
        reached.push(TenantContext.currentOrganizationId());
        return true;
      },
    };
    const tenants = { resolveHost: async () => "platform-org" };
    const mailer = provider.useFactory(delegate, tenants);
    assert.ok(mailer instanceof OnboardingMailer);

    const delivered = await TenantContext.run(() => mailer.send(MESSAGE), "attacker-org");

    assert.equal(delivered, true);
    assert.deepEqual(reached, ["platform-org"], "the delegate runs under the pinned tenant, not the request's");
  });

  describe("the controller's resume routes", () => {
    const handler = (name: "resumeSetup" | "requestResumeLink") => OnboardingController.prototype[name];

    test("resumeSetup is never cached and allows 10 requests a minute", () => {
      assert.deepEqual(Reflect.getMetadata("__headers__", handler("resumeSetup")), [{ name: "Cache-Control", value: "no-store" }]);
      assert.equal(Reflect.getMetadata("THROTTLER:LIMITdefault", handler("resumeSetup")), 10);
    });

    test("requestResumeLink answers 202 and allows 5 requests a minute", () => {
      assert.equal(Reflect.getMetadata("__httpCode__", handler("requestResumeLink")), 202);
      assert.equal(Reflect.getMetadata("THROTTLER:LIMITdefault", handler("requestResumeLink")), 5);
    });
  });
});
