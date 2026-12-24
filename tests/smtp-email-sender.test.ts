import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";
import { Logger } from "@nestjs/common";
import type { EmailMessage } from "../apps/api/src/notifications/email-sender";
import { SmtpEmailSender, SmtpTransport } from "../apps/api/src/notifications/smtp-email-sender";

const PASSWORD = "app-password-do-not-log";
const MESSAGE: EmailMessage = { to: "jane.doe@example.com", subject: "Subject", html: "<p>Body</p>", plainText: "Body" };

type Mail = Parameters<SmtpTransport["sendMail"]>[0];

function transportDouble(answer: { accepted: unknown[] } | Error) {
  const mails: Mail[] = [];
  const transport: SmtpTransport = {
    sendMail: async (mail) => {
      mails.push(mail);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { transport, mails };
}

function captureLogs(): string[] {
  const lines: string[] = [];
  mock.method(Logger.prototype, "error", (message: unknown) => void lines.push(String(message)));
  return lines;
}

const sender = (transport: SmtpTransport, fromName = "TDM Platform") =>
  new SmtpEmailSender({ host: "smtp.example.test", port: 465, user: "mailbox@example.test", password: PASSWORD, fromName, transport });

describe("the SMTP email sender", () => {
  afterEach(() => mock.restoreAll());

  test("an accepted recipient is a delivery, sent from the mailbox under the configured name", async () => {
    const { transport, mails } = transportDouble({ accepted: [MESSAGE.to] });

    assert.equal(await sender(transport).send(MESSAGE), true);
    assert.deepEqual(mails, [
      { from: '"TDM Platform" <mailbox@example.test>', to: MESSAGE.to, subject: "Subject", html: "<p>Body</p>", text: "Body" },
    ]);
  });

  test("a message without a plain-text part sends none", async () => {
    const { transport, mails } = transportDouble({ accepted: ["a@example.com"] });

    await sender(transport).send({ to: "a@example.com", subject: "S", html: "<p>H</p>" });

    assert.equal("text" in mails[0], false);
  });

  test("characters that could rewrite the From header are stripped from the name", async () => {
    const { transport, mails } = transportDouble({ accepted: ["x"] });

    await sender(transport, 'Evil" <ceo@bank.com>\r\nBcc: x').send(MESSAGE);

    assert.equal(mails[0].from, '"Evil ceo@bank.com Bcc: x" <mailbox@example.test>');
  });

  test("a recipient the server did not accept is not a delivery", async () => {
    const logs = captureLogs();

    assert.equal(await sender(transportDouble({ accepted: [] }).transport).send(MESSAGE), false);
    assert.deepEqual(logs.map((line) => JSON.parse(line)), [{ event: "smtp_email_rejected" }]);
  });

  test("a login or connection failure is not a delivery, never throws, and logs only codes", async () => {
    const logs = captureLogs();
    const failure = Object.assign(new Error(`535 bad login for ${MESSAGE.to} with ${PASSWORD}`), { code: "EAUTH", responseCode: 535 });

    assert.equal(await sender(transportDouble(failure).transport).send(MESSAGE), false);
    assert.deepEqual(logs.map((line) => JSON.parse(line)), [{ event: "smtp_email_send_failed", errorCode: "EAUTH", responseCode: 535 }]);
  });

  test("neither the password nor the recipient is ever logged", async () => {
    const logs = captureLogs();
    await sender(transportDouble({ accepted: [] }).transport).send(MESSAGE);
    await sender(transportDouble(new Error(`boom ${PASSWORD} ${MESSAGE.to}`)).transport).send(MESSAGE);

    assert.equal(logs.length, 2);
    for (const line of logs) assert.ok(!line.includes(PASSWORD) && !line.includes("jane.doe") && !line.includes("@"), `leaks: ${line}`);
  });
});
