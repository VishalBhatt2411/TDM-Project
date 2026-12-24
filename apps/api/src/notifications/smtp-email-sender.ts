import { Logger } from "@nestjs/common";
import { createTransport } from "nodemailer";
import { errorCodeOf } from "../common/error-code";
import { EmailMessage, EmailSender } from "./email-sender";

/** What this sender needs from an SMTP transport — nodemailer's, or a test double. */
export interface SmtpTransport {
  sendMail(mail: { from: string; to: string; subject: string; html: string; text?: string }): Promise<{ accepted: unknown[] }>;
}

export interface SmtpEmailSenderOptions {
  host: string;
  port: number;
  /** The mailbox that logs in and appears as the sender. */
  user: string;
  /** For Gmail: a Google App Password, never the account password. */
  password: string;
  fromName: string;
  /** Test seam; defaults to a nodemailer transport with hard socket timeouts. */
  transport?: SmtpTransport;
}

/** Display names come from configuration, but keep them out of the header syntax all the same. */
const toDisplayName = (name: string): string => name.replace(/["<>\\\p{Cc}]+/gu, " ").replace(/\s+/g, " ").trim();

/**
 * Sends mail through one SMTP mailbox (the platform's own, e.g. a Gmail account with an App Password). It depends on
 * no tenant and no request. Resolves true only when the server accepted the recipient, and never throws. Logs event
 * names and error codes only — never an address, the password or a server reply (which can quote the recipient).
 */
export class SmtpEmailSender implements EmailSender {
  private readonly logger = new Logger(SmtpEmailSender.name);
  private readonly transport: SmtpTransport;

  constructor(private readonly options: SmtpEmailSenderOptions) {
    this.transport =
      options.transport ??
      createTransport({
        host: options.host,
        port: options.port,
        secure: options.port === 465,
        auth: { user: options.user, pass: options.password },
        // Hard stops, longer than the 10 s a caller waits for an answer (see OnboardingService): a slow server is then
        // reported as "unconfirmed" by that deadline instead of being cut off here as a definite failure.
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 20_000,
      });
  }

  async send(message: EmailMessage): Promise<boolean> {
    try {
      const result = await this.transport.sendMail({
        from: `"${toDisplayName(this.options.fromName)}" <${this.options.user}>`,
        to: message.to,
        subject: message.subject,
        html: message.html,
        ...(message.plainText ? { text: message.plainText } : {}),
      });
      if (result.accepted.length > 0) return true;
      this.logger.error(JSON.stringify({ event: "smtp_email_rejected" }));
      return false;
    } catch (err) {
      const responseCode = (err as { responseCode?: unknown }).responseCode;
      this.logger.error(
        JSON.stringify({ event: "smtp_email_send_failed", errorCode: errorCodeOf(err), ...(typeof responseCode === "number" ? { responseCode } : {}) }),
      );
      return false;
    }
  }
}
