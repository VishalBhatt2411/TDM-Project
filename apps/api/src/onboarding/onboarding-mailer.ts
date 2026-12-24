import { Logger } from "@nestjs/common";
import { errorCodeOf } from "../common/error-code";
import { EmailMessage, EmailSender } from "../notifications/email-sender";
import { TenantContext } from "../tenancy/tenant-context";
import type { TenantResolverService } from "../tenancy/tenant-resolver.service";

/** DI token of the sender that carries every onboarding email (sign-up confirmation, wizard resend, resume link). */
export const ONBOARDING_EMAIL_SENDER = Symbol("OnboardingEmailSender");

export interface OnboardingMailerOptions {
  /** ONBOARDING_MAIL_ORGANIZATION_ID: the tenant whose Salesforce org sends the mail, when configured. */
  organizationId?: string;
  /** Host of the platform's own origin; the tenant it resolves to sends the mail when no organizationId is configured. */
  platformHostname: string;
}

type SenderResolution = { organizationId: string } | { reason: "lookup_failed" | "no_tenant"; errorCode?: string };

/**
 * Sends onboarding mail through one platform-pinned tenant instead of whichever tenant the request's Host header
 * resolves to — a header the caller chooses. A resume link only proves mailbox control if nobody but the mailbox can
 * read it, and the Salesforce org that sends a message can read it, so the sender must not be attacker-selectable.
 * With no pinned tenant (none configured, and the platform origin resolves to none) nothing is sent: it fails closed
 * rather than falling back to the request's tenant. Like every EmailSender it resolves to whether the mail went out and
 * never throws.
 */
export class OnboardingMailer implements EmailSender {
  private readonly logger = new Logger(OnboardingMailer.name);
  /** The sender last announced in the log, so a change of sender (a moved host, an edited variable) shows up once. */
  private lastLoggedOrganizationId: string | undefined;

  constructor(
    private readonly delegate: EmailSender,
    private readonly tenants: Pick<TenantResolverService, "resolveHost">,
    private readonly options: OnboardingMailerOptions,
  ) {}

  async send(message: EmailMessage): Promise<boolean> {
    const sender = await this.resolveSenderOrganization();
    if ("reason" in sender) {
      this.logger.error(JSON.stringify({ event: "onboarding_mail_sender_unresolved", reason: sender.reason, errorCode: sender.errorCode }));
      return false;
    }
    this.announceSender(sender.organizationId);
    return this.sendAsTenant(sender.organizationId, message);
  }

  private async resolveSenderOrganization(): Promise<SenderResolution> {
    if (this.options.organizationId) return { organizationId: this.options.organizationId };
    try {
      const organizationId = await this.tenants.resolveHost(this.options.platformHostname);
      return organizationId ? { organizationId } : { reason: "no_tenant" };
    } catch (err) {
      // A degraded lookup store reads as "no sender", but the log says it was the lookup and not the host.
      return { reason: "lookup_failed", errorCode: errorCodeOf(err) };
    }
  }

  private announceSender(organizationId: string): void {
    if (organizationId === this.lastLoggedOrganizationId) return;
    this.lastLoggedOrganizationId = organizationId;
    this.logger.log(JSON.stringify({ event: "onboarding_mail_sender_pinned", organizationId }));
  }

  /**
   * Runs the delegate inside `organizationId`'s tenant context — the ambient request tenant is ignored. It sets no
   * deadline: giving up on a send that is still running would not stop it, so the caller that needs to answer a person
   * decides what an unfinished send means (see OnboardingService).
   */
  private async sendAsTenant(organizationId: string, message: EmailMessage): Promise<boolean> {
    try {
      return await TenantContext.run(async () => this.delegate.send(message), organizationId);
    } catch {
      return false;
    }
  }
}
