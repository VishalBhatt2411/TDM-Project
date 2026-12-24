import { EmailSender } from "../notifications/email-sender";
import { SmtpEmailSender, SmtpEmailSenderOptions } from "../notifications/smtp-email-sender";
import type { TenantResolverService } from "../tenancy/tenant-resolver.service";
import { OnboardingMailer } from "./onboarding-mailer";

export interface OnboardingEmailConfig {
  /** ONBOARDING_SMTP_*: the platform's own mailbox sends the mail. */
  smtp?: Omit<SmtpEmailSenderOptions, "transport">;
  /** The pinned-Salesforce fallback used while no SMTP mailbox is configured (see OnboardingMailer). */
  organizationId?: string;
  platformHostname: string;
}

/**
 * Picks the sender for all onboarding mail: the platform's own SMTP mailbox when configured — it depends on no tenant
 * and its From name is fixed — otherwise the pinned-Salesforce OnboardingMailer. Neither ever uses the tenant the
 * request's Host header selected.
 */
export function createOnboardingEmailSender(
  tenantSender: EmailSender,
  tenants: Pick<TenantResolverService, "resolveHost">,
  config: OnboardingEmailConfig,
): EmailSender {
  if (config.smtp) return new SmtpEmailSender(config.smtp);
  return new OnboardingMailer(tenantSender, tenants, { organizationId: config.organizationId, platformHostname: config.platformHostname });
}
