import { Module } from "@nestjs/common";
import { env } from "../common/env";
import { EMAIL_SENDER, EmailSender } from "../notifications/email-sender";
import { TenantResolverService } from "../tenancy/tenant-resolver.service";
import { OnboardingController } from "./onboarding.controller";
import { ONBOARDING_EMAIL_SENDER, OnboardingMailer } from "./onboarding-mailer";
import { OnboardingService } from "./onboarding.service";
import { OnboardingTokenGuard } from "./onboarding-token.guard";

@Module({
  controllers: [OnboardingController],
  providers: [
    OnboardingService,
    OnboardingTokenGuard,
    {
      // All onboarding mail leaves through one platform-pinned tenant, not the request's (see OnboardingMailer).
      provide: ONBOARDING_EMAIL_SENDER,
      inject: [EMAIL_SENDER, TenantResolverService],
      useFactory: (delegate: EmailSender, tenants: TenantResolverService): EmailSender =>
        new OnboardingMailer(delegate, tenants, {
          organizationId: env.onboardingMailOrganizationId,
          platformHostname: new URL(env.adminWebOrigin).hostname,
        }),
    },
  ],
})
export class OnboardingModule {}
