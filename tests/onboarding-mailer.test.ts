import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";
import { Logger } from "@nestjs/common";
import type { EmailMessage } from "../apps/api/src/notifications/email-sender";
import { OnboardingMailer } from "../apps/api/src/onboarding/onboarding-mailer";
import { TenantContext } from "../apps/api/src/tenancy/tenant-context";

const MESSAGE: EmailMessage = { to: "jane.doe@example.com", subject: "Subject", html: "<p>Body</p>", plainText: "Body" };
const PLATFORM_HOST = "admin.tdm.example.test";

/** A delegate that records which tenant its send ran for — before and after an await, as the real one does I/O. */
function recordingDelegate(delivered = true) {
  const tenants: (string | undefined)[] = [];
  const sender = {
    send: async (_message: EmailMessage) => {
      tenants.push(TenantContext.currentOrganizationId());
      await Promise.resolve();
      tenants.push(TenantContext.currentOrganizationId());
      return delivered;
    },
  };
  return { sender, tenants };
}

function resolver(answer: string | null | Error) {
  const hosts: (string | undefined)[] = [];
  return {
    hosts,
    resolveHost: async (hostname: string | undefined) => {
      hosts.push(hostname);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

function captureLogs(level: "error" | "log"): string[] {
  const lines: string[] = [];
  mock.method(Logger.prototype, level, (message: unknown) => void lines.push(String(message)));
  return lines;
}
const captureErrorLogs = () => captureLogs("error");

describe("the onboarding mailer", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  test("sends as the configured tenant whatever tenant the request's host resolved to", async () => {
    const { sender, tenants } = recordingDelegate();
    const lookup = resolver("someone-else");
    const mailer = new OnboardingMailer(sender, lookup, { organizationId: "pinned-org", platformHostname: PLATFORM_HOST });

    const delivered = await TenantContext.run(() => mailer.send(MESSAGE), "attacker-org");

    assert.equal(delivered, true);
    assert.deepEqual(tenants, ["pinned-org", "pinned-org"]);
    assert.deepEqual(lookup.hosts, [], "an explicit tenant is used without any lookup");
  });

  test("without a configured tenant, sends as the tenant the platform's own host resolves to", async () => {
    const { sender, tenants } = recordingDelegate();
    const lookup = resolver("platform-org");
    const mailer = new OnboardingMailer(sender, lookup, { platformHostname: PLATFORM_HOST });

    await TenantContext.run(() => mailer.send(MESSAGE), "attacker-org");

    assert.deepEqual(lookup.hosts, [PLATFORM_HOST]);
    assert.deepEqual(tenants, ["platform-org", "platform-org"]);
  });

  test("sends as the pinned tenant even when the request carries no tenant at all", async () => {
    const { sender, tenants } = recordingDelegate();
    const mailer = new OnboardingMailer(sender, resolver(null), { organizationId: "pinned-org", platformHostname: PLATFORM_HOST });

    await mailer.send(MESSAGE);

    assert.deepEqual(tenants, ["pinned-org", "pinned-org"]);
  });

  test("passes the message through untouched and reports the delegate's answer", async () => {
    for (const answer of [true, false]) {
      const received: EmailMessage[] = [];
      const delegate = {
        send: async (message: EmailMessage) => {
          received.push(message);
          return answer;
        },
      };
      const mailer = new OnboardingMailer(delegate, resolver(null), { organizationId: "pinned-org", platformHostname: PLATFORM_HOST });

      assert.equal(await mailer.send(MESSAGE), answer);
      assert.deepEqual(received, [MESSAGE]);
    }
  });

  test("fails closed when no tenant can be resolved: nothing is sent and one event-only line is logged", async () => {
    const errors = captureErrorLogs();
    const { sender, tenants } = recordingDelegate();
    const mailer = new OnboardingMailer(sender, resolver(null), { platformHostname: PLATFORM_HOST });

    // The request's own tenant is present, and must not be used as a fallback.
    const delivered = await TenantContext.run(() => mailer.send(MESSAGE), "attacker-org");

    assert.equal(delivered, false);
    assert.deepEqual(tenants, []);
    assert.deepEqual(errors.map((line) => JSON.parse(line)), [{ event: "onboarding_mail_sender_unresolved", reason: "no_tenant" }]);
    assert.ok(!errors.join("").includes("jane.doe"), "the address is never logged");
  });

  test("treats a failing tenant lookup like an unresolved one, logging its error code and never its message", async () => {
    const errors = captureErrorLogs();
    const { sender, tenants } = recordingDelegate();
    const failure = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), { code: "P1001" });
    const mailer = new OnboardingMailer(sender, resolver(failure), { platformHostname: PLATFORM_HOST });

    assert.equal(await mailer.send(MESSAGE), false);

    assert.deepEqual(tenants, []);
    assert.deepEqual(errors.map((line) => JSON.parse(line)), [
      { event: "onboarding_mail_sender_unresolved", reason: "lookup_failed", errorCode: "P1001" },
    ]);
    assert.ok(!errors.join("").includes("10.0.0.5"), "the error message is never logged");
  });

  test("logs the sender it pins once, and again only when the resolved sender changes", async () => {
    const info = captureLogs("log");
    const { sender } = recordingDelegate();
    let platformOrg = "platform-org-1";
    const lookup = { resolveHost: async () => platformOrg };
    const mailer = new OnboardingMailer(sender, lookup, { platformHostname: PLATFORM_HOST });

    await mailer.send(MESSAGE);
    await mailer.send(MESSAGE);
    platformOrg = "platform-org-2";
    await mailer.send(MESSAGE);
    await mailer.send(MESSAGE);

    assert.deepEqual(info.map((line) => JSON.parse(line)), [
      { event: "onboarding_mail_sender_pinned", organizationId: "platform-org-1" },
      { event: "onboarding_mail_sender_pinned", organizationId: "platform-org-2" },
    ]);
  });

  test("an explicitly configured sender is logged as pinned too, and an unresolved send logs none", async () => {
    const info = captureLogs("log");
    captureErrorLogs();
    const { sender } = recordingDelegate();

    await new OnboardingMailer(sender, resolver(null), { organizationId: "pinned-org", platformHostname: PLATFORM_HOST }).send(MESSAGE);
    await new OnboardingMailer(sender, resolver(null), { platformHostname: PLATFORM_HOST }).send(MESSAGE);

    assert.deepEqual(info.map((line) => JSON.parse(line)), [{ event: "onboarding_mail_sender_pinned", organizationId: "pinned-org" }]);
  });

  test("a delegate that throws yields false instead of throwing", async () => {
    const delegate = {
      send: async (): Promise<boolean> => {
        throw new Error("callout failed");
      },
    };
    const mailer = new OnboardingMailer(delegate, resolver(null), { organizationId: "pinned-org", platformHostname: PLATFORM_HOST });

    assert.equal(await mailer.send(MESSAGE), false);
  });
});
