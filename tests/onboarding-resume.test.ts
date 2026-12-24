import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, mock, test } from "node:test";
import { BadRequestException, HttpException, Logger, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sha256Hex } from "../integrations/postgres/src/hash";
import type { ResumeLinkIssue } from "../integrations/postgres/src/repositories/organization.repository";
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

interface OrganizationFields {
  id: string;
  name: string;
  slug: string;
  sfConsumerKey: string | null;
  hasConsumerSecret: boolean;
  hasRefreshToken: boolean;
  sfInstanceUrl: string | null;
  sfLoginUrl: string;
  sfOrgId: string | null;
  connectionStatus: "pending" | "connected" | "error";
  connectionError: string | null;
  metadataDeployedAt: Date | null;
  encryptionKeyVersion: number;
  emailVerified: boolean;
  createdAt: Date;
}

interface StoredOrganization {
  record: OrganizationFields;
  contactEmail: string | null;
  setupTokenHash: string | null;
}

/** A sign-up as the service reads it. The company name deliberately differs from the identifier, so a mail that used it would show. */
function stored(fields: Partial<OrganizationFields> = {}, rest: Partial<Omit<StoredOrganization, "record">> = {}): StoredOrganization {
  return {
    record: {
      id: "org-1",
      name: "Zephyr Holdings Pty",
      slug: "acme-autos",
      sfConsumerKey: null,
      hasConsumerSecret: false,
      hasRefreshToken: false,
      sfInstanceUrl: null,
      sfLoginUrl: "https://login.salesforce.com",
      sfOrgId: null,
      connectionStatus: "pending",
      connectionError: null,
      metadataDeployedAt: null,
      encryptionKeyVersion: 1,
      emailVerified: false,
      createdAt: new Date("2026-12-20T09:00:00Z"),
      ...fields,
    },
    contactEmail: "jane.doe@example.com",
    setupTokenHash: null,
    ...rest,
  };
}

/**
 * Stands in for OrganizationRepository with the contract its methods document: a link is single-use and per organization,
 * redeeming rotates the setup token, verifies the email and spends the organization's other links, and a finished
 * organization is out of reach. The real repository's statements are tested in organization-resume-link.test.ts.
 */
class FakeOrganizations {
  readonly links = new Map<string, { organizationId: string; spent: boolean; expiresAt: Date }>();
  readonly issued: { organizationId: string; tokenHash: string }[] = [];
  readonly discarded: string[] = [];
  /** Answered by issueResumeLink instead of issuing, when it is not "issued". */
  issueOutcome: ResumeLinkIssue = "issued";
  private readonly byId: Map<string, StoredOrganization>;

  constructor(organizations: StoredOrganization[]) {
    this.byId = new Map(organizations.map((organization) => [organization.record.id, organization]));
  }

  async findIncompleteBySlug(slug: string) {
    for (const { record, contactEmail } of this.byId.values()) {
      if (record.slug === slug.toLowerCase() && record.metadataDeployedAt === null) return { id: record.id, slug: record.slug, contactEmail };
    }
    return null;
  }

  async issueResumeLink(input: { organizationId: string; tokenHash: string }): Promise<ResumeLinkIssue> {
    if (this.issueOutcome !== "issued") return this.issueOutcome;
    this.issued.push({ ...input });
    this.links.set(input.tokenHash, { organizationId: input.organizationId, spent: false, expiresAt: new Date(Date.now() + 60 * 60_000) });
    return "issued";
  }

  async discardResumeLink(tokenHash: string): Promise<void> {
    this.discarded.push(tokenHash);
    if (this.links.get(tokenHash)?.spent === false) this.links.delete(tokenHash);
  }

  async redeemResumeLink(input: { organizationId: string; tokenHash: string; setupTokenHash: string }): Promise<boolean> {
    const organization = this.byId.get(input.organizationId);
    const link = this.links.get(input.tokenHash);
    if (!organization || organization.record.metadataDeployedAt !== null) return false;
    if (!link || link.organizationId !== input.organizationId || link.spent || link.expiresAt.getTime() <= Date.now()) return false;
    organization.setupTokenHash = input.setupTokenHash;
    organization.record.emailVerified = true;
    for (const other of this.links.values()) {
      if (other.organizationId === input.organizationId) other.spent = true;
    }
    return true;
  }

  /** A copy, as a database read is: the caller never holds the stored row itself. */
  async findById(id: string) {
    const record = this.byId.get(id)?.record;
    return record ? { ...record } : null;
  }

  async findContactEmail(id: string) {
    return this.byId.get(id)?.contactEmail ?? null;
  }

  async saveEmailVerificationToken(): Promise<void> {}

  async matchesOnboardingToken(id: string, tokenHash: string) {
    return this.byId.get(id)?.setupTokenHash === tokenHash;
  }

  /** Test control: the link's hour is up. */
  expire(tokenHash: string): void {
    const link = this.links.get(tokenHash);
    if (link) link.expiresAt = new Date(Date.now() - 60 * 60_000);
  }

  /** Test control: the organization finished setup meanwhile. */
  complete(id: string): void {
    const organization = this.byId.get(id);
    if (organization) organization.record.metadataDeployedAt = new Date("2026-12-22T00:00:00Z");
  }
}

/** Lets every already-queued microtask run; setImmediate is not one of the mocked timer APIs. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(options: { organizations?: StoredOrganization[]; delivered?: boolean; send?: () => Promise<boolean> } = {}) {
  const store = new FakeOrganizations(options.organizations ?? [stored()]);
  const sent: EmailMessage[] = [];
  const emailSender = {
    send: async (message: EmailMessage) => {
      sent.push(message);
      return options.send ? options.send() : (options.delivered ?? true);
    },
  };
  const unused = {} as never;
  // The sender is the seventh constructor argument: the position EMAIL_SENDER used to occupy.
  const service = new OnboardingService(store as never, unused, unused, unused, unused, unused, emailSender);
  return { service, store, sent };
}

const tokenIn = (message: EmailMessage | undefined): string => /token=([0-9a-f]{64})/.exec(message?.plainText ?? "")?.[1] ?? assert.fail("no token in the mail");

/** What a person types on the setup page: the stored address in another case, with stray whitespace around it. */
const TYPED = { slug: "acme-autos", adminEmail: "  Jane.Doe@EXAMPLE.com " };

const KEY = "3MVG9-consumer-key-0000";
const SAVED = { sfConsumerKey: KEY, hasConsumerSecret: true } as const;

const STATES: { name: string; fields: Partial<OrganizationFields>; step: string }[] = [
  { name: "unverified", fields: { emailVerified: false }, step: "credentials" },
  { name: "verified, with no credentials", fields: { emailVerified: true }, step: "credentials" },
  { name: "credentials saved, not yet authorized", fields: { emailVerified: true, ...SAVED, connectionStatus: "pending" }, step: "credentials" },
  { name: "authorization failed", fields: { emailVerified: true, ...SAVED, connectionStatus: "error", connectionError: "access_denied" }, step: "connecting" },
  {
    name: "connected, with a failed deploy",
    fields: { emailVerified: true, ...SAVED, hasRefreshToken: true, connectionStatus: "connected", connectionError: "Deploy did not succeed." },
    step: "connecting",
  },
];

describe("resuming an unfinished setup", () => {
  const logs: string[] = [];

  before(() => {
    const added = Object.entries(TEST_ENV).filter(([key]) => process.env[key] === undefined);
    for (const [key, value] of added) process.env[key] = value;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ({ OnboardingService } = require("../apps/api/src/onboarding/onboarding.service"));
    } finally {
      for (const [key] of added) delete process.env[key];
    }
  });

  beforeEach(() => {
    logs.length = 0;
    for (const level of ["log", "warn", "error"] as const) {
      mock.method(Logger.prototype, level, (message: unknown) => void logs.push(String(message)));
    }
  });

  afterEach(() => {
    mock.restoreAll();
    mock.timers.reset();
  });

  describe("asking for a link", () => {
    for (const state of STATES) {
      test(`emails one link to the stored address while the setup is ${state.name}`, async () => {
        const { service, store, sent } = setup({ organizations: [stored(state.fields)] });

        assert.equal(await service.requestResumeLink(TYPED), undefined);

        assert.equal(sent.length, 1);
        const [mail] = sent;
        assert.equal(mail?.to, "jane.doe@example.com", "the stored address, not the one typed");
        assert.match(mail?.html ?? "", /href="[^"]*\/onboarding\/continue#org=org-1&token=[0-9a-f]{64}"/);
        assert.match(mail?.plainText ?? "", /\/onboarding\/continue#org=org-1&token=[0-9a-f]{64}/);
        assert.deepEqual(store.issued, [{ organizationId: "org-1", tokenHash: sha256Hex(tokenIn(mail)) }], "only the hash is stored");
      });
    }

    test("names the company by its identifier, never its free-text name, and explains what the link does", async () => {
      const { service, sent } = setup();
      await service.requestResumeLink(TYPED);

      const [mail] = sent;
      assert.equal(mail?.subject, "Continue setting up your dealership");
      for (const body of [mail?.html ?? "", mail?.plainText ?? ""]) {
        assert.match(body, /acme-autos/);
        assert.doesNotMatch(body, /zephyr/i);
        assert.match(body, /on the device where you want to continue/);
        assert.match(body, /works once, for 60 minutes/);
        assert.match(body, /Continuing in a new browser stops the setup in any other browser/);
        assert.match(body, /If you did not ask for this email, you can ignore it/);
      }
    });

    test("gives one and the same 404 whether the setup is unknown, finished, has no address, or the address differs", async () => {
      const cases: { name: string; organizations: StoredOrganization[]; request: typeof TYPED; outcome?: ResumeLinkIssue }[] = [
        { name: "unknown identifier", organizations: [stored()], request: { ...TYPED, slug: "someone-else" } },
        { name: "finished setup", organizations: [stored({ metadataDeployedAt: new Date("2026-12-01T00:00:00Z") })], request: TYPED },
        { name: "no stored address", organizations: [stored({}, { contactEmail: null })], request: TYPED },
        { name: "another address", organizations: [stored()], request: { ...TYPED, adminEmail: "someone.else@example.com" } },
        { name: "finished while the link was being issued", organizations: [stored()], request: TYPED, outcome: "unavailable" },
      ];

      const answers = new Set<string>();
      for (const { name, organizations, request, outcome } of cases) {
        const { service, store, sent } = setup({ organizations });
        if (outcome) store.issueOutcome = outcome;

        await assert.rejects(service.requestResumeLink(request), (err: unknown) => {
          assert.ok(err instanceof NotFoundException, name);
          answers.add(err.message);
          return true;
        });
        assert.equal(sent.length, 0, name);
        assert.equal(store.issued.length, 0, name);
      }
      assert.deepEqual([...answers], ["No unfinished setup was found for that identifier and email."]);
    });

    for (const outcome of ["too_soon", "too_many"] as const) {
      test(`answers 429 and sends nothing when the organization is ${outcome}`, async () => {
        const { service, store, sent } = setup();
        store.issueOutcome = outcome;

        await assert.rejects(service.requestResumeLink(TYPED), (err: unknown) => {
          assert.ok(err instanceof HttpException);
          assert.equal(err.getStatus(), 429);
          assert.equal(err.message, "A link was emailed recently. Check your inbox and spam folder, or try again in a few minutes.");
          return true;
        });
        assert.equal(sent.length, 0);
      });
    }

    for (const [name, send] of [
      ["answered false", undefined],
      ["threw", async (): Promise<boolean> => Promise.reject(new Error("callout failed"))],
    ] as const) {
      test(`a send that ${name} discards exactly that link and answers 503`, async () => {
        const { service, store, sent } = setup({ delivered: false, send });

        await assert.rejects(service.requestResumeLink(TYPED), (err: unknown) => {
          assert.ok(err instanceof ServiceUnavailableException);
          assert.equal(err.message, "We couldn't send the email right now. Try again in a minute.");
          return true;
        });

        assert.equal(sent.length, 1, "the attempt went through the injected sender");
        assert.deepEqual(store.discarded, [sha256Hex(tokenIn(sent[0]))]);
        assert.equal(store.links.size, 0, "the failed attempt leaves no link behind to use up the interval or the cap");
      });
    }
  });

  describe("a send the provider has not answered within the deadline", () => {
    const NEVER = () => new Promise<boolean>(() => undefined);

    test("keeps the link, logs the unconfirmed event and answers 503 with its own message", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      const { service, store, sent } = setup({ send: NEVER });

      let settled = false;
      const outcome = assert.rejects(service.requestResumeLink(TYPED), (err: unknown) => {
        assert.ok(err instanceof ServiceUnavailableException);
        assert.equal(err.message, "We couldn't confirm the email was sent. Check your inbox, or try again in a few minutes.");
        return true;
      }).then(() => void (settled = true));
      await flush();
      mock.timers.tick(9_999);
      await flush();
      assert.equal(settled, false, "still waiting one millisecond before the deadline");

      mock.timers.tick(1);
      await outcome;

      assert.deepEqual(store.discarded, [], "a message that may still arrive keeps its link");
      assert.deepEqual([...store.links.keys()], [sha256Hex(tokenIn(sent[0]))]);
      assert.deepEqual(logs.map((line) => JSON.parse(line)), [{ event: "onboarding_resume_email_unconfirmed", organizationId: "org-1" }]);
    });

    test("the kept link still works if the email does arrive, and still counts against the interval", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      const { service, store, sent } = setup({ send: NEVER });
      const outcome = assert.rejects(service.requestResumeLink(TYPED), ServiceUnavailableException);
      await flush();
      mock.timers.tick(10_000);
      await outcome;

      const resumed = await service.resumeSetup({ organizationId: "org-1", token: tokenIn(sent[0]) });

      assert.equal(resumed.id, "org-1");
      assert.equal(store.links.size, 1);
    });

    test("a send that answers in time is not cut short, and no deadline is left running", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      const { service, store } = setup();

      await service.requestResumeLink(TYPED);
      mock.timers.tick(10_000);
      await flush();

      assert.equal(store.links.size, 1);
      assert.deepEqual(logs.map((line) => JSON.parse(line).event), ["onboarding_resume_link_issued"]);
    });

    test("sign-up and resend treat it as not sent", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      const { service } = setup({ send: NEVER });

      const outcome = assert.rejects(service.resendVerification("org-1"), (err: unknown) => {
        assert.ok(err instanceof ServiceUnavailableException);
        assert.equal(err.message, "We couldn't send the email right now. Try again in a minute.");
        return true;
      });
      await flush();
      mock.timers.tick(10_000);
      await outcome;
      assert.deepEqual(logs, [], "only a failed send is logged as a failure");
    });
  });

  describe("redeeming the link", () => {
    for (const state of STATES) {
      test(`verifies, rotates the setup token and reports the step while the setup is ${state.name}`, async () => {
        const oldSetupToken = "1".repeat(64);
        const { service, sent } = setup({ organizations: [stored(state.fields, { setupTokenHash: sha256Hex(oldSetupToken) })] });
        assert.equal(await service.holdsSetupToken("org-1", oldSetupToken), true);
        await service.requestResumeLink(TYPED);

        const resumed = await service.resumeSetup({ organizationId: "org-1", token: tokenIn(sent[0]) });

        assert.match(resumed.onboardingToken, /^[0-9a-f]{64}$/);
        assert.equal(resumed.id, "org-1");
        assert.equal(resumed.emailVerified, true);
        assert.equal(resumed.setupStep, state.step);
        assert.equal(resumed.credentialsSaved, state.fields.sfConsumerKey !== undefined);
        assert.equal("contactEmailMasked" in resumed, false);
        assert.equal(await service.holdsSetupToken("org-1", oldSetupToken), false, "the earlier setup token no longer works");
        assert.equal(await service.holdsSetupToken("org-1", resumed.onboardingToken), true);
      });
    }

    test("an unverified setup reads as unverified before the link is opened and verified after", async () => {
      const { service, sent } = setup();
      await service.requestResumeLink(TYPED);
      assert.equal((await service.getStatus("org-1")).emailVerified, false);

      const resumed = await service.resumeSetup({ organizationId: "org-1", token: tokenIn(sent[0]) });

      assert.equal(resumed.emailVerified, true);
      assert.equal((await service.getStatus("org-1")).emailVerified, true);
    });

    test("a link can be redeemed once", async () => {
      const { service, sent } = setup();
      await service.requestResumeLink(TYPED);
      const request = { organizationId: "org-1", token: tokenIn(sent[0]) };

      await service.resumeSetup(request);

      await assert.rejects(service.resumeSetup(request), BadRequestException);
    });

    test("an unknown, expired, foreign or finished-setup link fails with one and the same message", async () => {
      const answers = new Map<string, string>();
      const attempt = (name: string, run: () => Promise<unknown>) =>
        assert.rejects(run, (err: unknown) => {
          assert.ok(err instanceof BadRequestException, name);
          answers.set(name, err.message);
          return true;
        });

      const unknown = setup();
      await attempt("unknown", () => unknown.service.resumeSetup({ organizationId: "org-1", token: "e".repeat(64) }));

      const expired = setup();
      await expired.service.requestResumeLink(TYPED);
      expired.store.expire(sha256Hex(tokenIn(expired.sent[0])));
      await attempt("expired", () => expired.service.resumeSetup({ organizationId: "org-1", token: tokenIn(expired.sent[0]) }));

      const foreign = setup({ organizations: [stored(), stored({ id: "org-2", slug: "second-autos" })] });
      await foreign.service.requestResumeLink(TYPED);
      await attempt("another organization", () => foreign.service.resumeSetup({ organizationId: "org-2", token: tokenIn(foreign.sent[0]) }));

      const finished = setup();
      await finished.service.requestResumeLink(TYPED);
      finished.store.complete("org-1");
      await attempt("finished", () => finished.service.resumeSetup({ organizationId: "org-1", token: tokenIn(finished.sent[0]) }));

      assert.deepEqual([...answers.keys()], ["unknown", "expired", "another organization", "finished"]);
      assert.deepEqual([...new Set(answers.values())], ["This link is invalid or has expired. Enter your identifier and email on the setup page to get a new one."]);
    });
  });

  describe("the status read", () => {
    test("tells a returning person where to continue, with the saved key and login URL", async () => {
      const { service } = setup({
        organizations: [stored({ emailVerified: true, ...SAVED, sfLoginUrl: "https://acme.my.salesforce.com", connectionStatus: "pending" })],
      });

      const status = await service.getStatus("org-1");

      assert.equal(status.setupStep, "credentials");
      assert.equal(status.credentialsSaved, true);
      assert.equal(status.consumerKey, KEY);
      assert.equal(status.loginUrl, "https://acme.my.salesforce.com");
      assert.ok(!Object.keys(status).some((field) => /secret|token/i.test(field)), "no secret or token field is ever part of it");
    });

    test("reports nothing saved before the Connected App credentials exist", async () => {
      const { service } = setup({ organizations: [stored({ emailVerified: true })] });

      const status = await service.getStatus("org-1");

      assert.equal(status.setupStep, "credentials");
      assert.equal(status.credentialsSaved, false);
      assert.equal(status.consumerKey, null);
      assert.equal(status.loginUrl, "https://login.salesforce.com");
    });
  });

  describe("logging", () => {
    test("carries only event names and the organization id — no address, token, hash or typed identifier", async () => {
      const unknown = setup();
      await assert.rejects(unknown.service.requestResumeLink({ ...TYPED, slug: "someone-else" }), NotFoundException);

      const happy = setup();
      await happy.service.requestResumeLink(TYPED);
      const request = { organizationId: "org-1", token: tokenIn(happy.sent[0]) };
      await happy.service.resumeSetup(request);
      await assert.rejects(happy.service.resumeSetup(request), BadRequestException);

      const blocked = setup();
      blocked.store.issueOutcome = "too_soon";
      await assert.rejects(blocked.service.requestResumeLink(TYPED), HttpException);

      const failedSend = setup({ delivered: false });
      await assert.rejects(failedSend.service.requestResumeLink(TYPED), ServiceUnavailableException);

      assert.deepEqual(logs.map((line) => JSON.parse(line)), [
        { event: "onboarding_resume_link_issued", organizationId: "org-1" },
        { event: "onboarding_resumed", organizationId: "org-1" },
        { event: "onboarding_resume_link_blocked", organizationId: "org-1", reason: "too_soon" },
        { event: "onboarding_resume_email_failed", organizationId: "org-1" },
      ]);
      for (const line of logs) {
        assert.doesNotMatch(line, /@/, "no address");
        assert.doesNotMatch(line, /[0-9a-f]{64}/, "no token or hash");
        assert.doesNotMatch(line, /someone-else|acme-autos|zephyr/i, "no identifier or company name");
      }
    });
  });
});
