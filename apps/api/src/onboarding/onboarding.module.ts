import { Module } from "@nestjs/common";
import { env } from "../common/env";
import { EMAIL_SENDER, EmailSender } from "../notifications/email-sender";
import { TenantResolverService } from "../tenancy/tenant-resolver.service";
import { OnboardingController } from "./onboarding.controller";
import { createOnboardingEmailSender } from "./onboarding-email-sender";
import { ONBOARDING_EMAIL_SENDER } from "./onboarding-mailer";
import { OnboardingService } from "./onboarding.service";
import { OnboardingTokenGuard } from "./onboarding-token.guard";

@Module({
  controllers: [OnboardingController],
  providers: [
    OnboardingService,
    OnboardingTokenGuard,
    {
      // All onboarding mail leaves through the platform's own SMTP mailbox when configured, else one platform-pinned tenant —
      // never the request's tenant (see OnboardingMailer).
      provide: ONBOARDING_EMAIL_SENDER,
      inject: [EMAIL_SENDER, TenantResolverService],
      useFactory: (delegate: EmailSender, tenants: TenantResolverService): EmailSender =>
        createOnboardingEmailSender(delegate, tenants, {
          smtp: env.onboardingSmtp,
          organizationId: env.onboardingMailOrganizationId,
          platformHostname: new URL(env.adminWebOrigin).hostname,
        }),
    },
  ],
})
export class OnboardingModule {}
