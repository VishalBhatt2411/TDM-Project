import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import type { EmailMessage } from "../apps/api/src/notifications/email-sender";

// onboarding.service reads the validated process environment when it is first imported, so give it a
// throwaway one for the import and take it back out so no other test file sees these values.
const TEST_ENV = {
  DATABASE_URL: "postgresql://test:test@localhost:5432/test",
  JWT_SECRET: "x".repeat(40),
  ENCRYPTION_KEY: "a".repeat(64),
  WEB_ORIGIN: "http://localhost:5173",
};

let OnboardingService: typeof import("../apps/api/src/onboarding/onboarding.service").OnboardingService;
let maskEmail: typeof import("../apps/api/src/onboarding/onboarding.service").maskEmail;

before(() => {
  const added = Object.entries(TEST_ENV).filter(([key]) => process.env[key] === undefined);
  for (const [key, value] of added) process.env[key] = value;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ({ OnboardingService, maskEmail } = require("../apps/api/src/onboarding/onboarding.service"));
  } finally {
    for (const [key] of added) delete process.env[key];
  }
});

function setup(options: { emailVerified?: boolean; contactEmail?: string | null; delivered?: boolean } = {}) {
  const { emailVerified = false, contactEmail = "jane.doe@example.com", delivered = true } = options;
  const savedTokenHashes: string[] = [];
  const sent: EmailMessage[] = [];
  const organizations = {
    findById: async () => ({ id: "org-1", name: "Acme Motors", slug: "acme", connectionStatus: "pending", connectionError: null, metadataDeployedAt: null, emailVerified }),
    findContactEmail: async () => contactEmail,
    saveEmailVerificationToken: async (_id: string, hash: string) => void savedTokenHashes.push(hash),
  };
  const emailSender = {
    send: async (message: EmailMessage) => {
      sent.push(message);
      return delivered;
    },
  };
  const unused = {} as never;
  const service = new OnboardingService(organizations as never, unused, unused, unused, unused, unused, emailSender);
  return { service, savedTokenHashes, sent };
}

describe("resending the verification email", () => {
  test("issues a fresh link and sends it to the stored address", async () => {
    const { service, savedTokenHashes, sent } = setup();
    await service.resendVerification("org-1");

    assert.equal(savedTokenHashes.length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.to, "jane.doe@example.com");
    assert.match(sent[0]?.html ?? "", /\/onboarding\/verify#org=org-1&token=[0-9a-f]{64}/);
  });

  test("reports a send that did not go out instead of pretending it was sent", async () => {
    const { service } = setup({ delivered: false });
    await assert.rejects(service.resendVerification("org-1"), ServiceUnavailableException);
  });

  test("reports a sign-up with no address on file and sends nothing", async () => {
    const { service, savedTokenHashes, sent } = setup({ contactEmail: null });
    await assert.rejects(service.resendVerification("org-1"), ConflictException);
    assert.equal(sent.length, 0);
    assert.equal(savedTokenHashes.length, 0);
  });

  test("does nothing once the email is already verified", async () => {
    const { service, savedTokenHashes, sent } = setup({ emailVerified: true });
    await service.resendVerification("org-1");
    assert.equal(sent.length, 0);
    assert.equal(savedTokenHashes.length, 0);
  });
});

describe("the status read", () => {
  test("shows where the link went, partly hidden, while the email is unverified", async () => {
    const { service } = setup();
    const status = await service.getStatus("org-1");
    assert.equal(status.contactEmailMasked, "j***@example.com");
    assert.ok(!JSON.stringify(status).includes("jane.doe"));
  });

  test("omits the address once verified", async () => {
    const { service } = setup({ emailVerified: true });
    const status = await service.getStatus("org-1");
    assert.equal("contactEmailMasked" in status, false);
  });

  test("reports no address for a sign-up that has none", async () => {
    const { service } = setup({ contactEmail: null });
    assert.equal((await service.getStatus("org-1")).contactEmailMasked, null);
  });
});

describe("maskEmail", () => {
  test("keeps the first character and the domain", () => {
    assert.equal(maskEmail("jane.doe@example.com"), "j***@example.com");
    assert.equal(maskEmail("a@b.co"), "a***@b.co");
  });

  test("hides everything when there is no usable local part", () => {
    assert.equal(maskEmail("not-an-address"), "***");
    assert.equal(maskEmail("@example.com"), "***");
  });
});
