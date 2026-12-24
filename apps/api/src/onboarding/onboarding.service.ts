import { randomBytes } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { runInBackground } from "../common/background-tasks";
import { errorCodeOf } from "../common/error-code";
import { StaffAssignment, StaffAssignmentConflictError, StaffAssignmentRepository } from "@tdm/domain";
import {
  OrganizationRecord,
  OrganizationRepository,
  OrganizationSlugTakenError,
  RESUME_LINK_TTL_MS,
  sha256Hex,
  StaffOAuthStateRepository,
  StaffUserRepository,
} from "@tdm/postgres-adapter";
import {
  ORGANIZATION_REPOSITORY,
  SALESFORCE_IDENTITY_PROVIDER_FACTORY,
  STAFF_ASSIGNMENT_REPOSITORY,
  STAFF_OAUTH_STATE_REPOSITORY,
  STAFF_USER_REPOSITORY,
  TENANT_METADATA_DEPLOYER,
} from "../infrastructure/tokens";
import { SalesforceIdentityProviderFactory } from "../infrastructure/identity-provider-factory";
import { TenantMetadataDeployer } from "../infrastructure/metadata-deployer";
import { TenantContext } from "../tenancy/tenant-context";
import { OAUTH_STATE_TTL_MS } from "../auth/auth.constants";
import { EmailMessage, EmailSender } from "../notifications/email-sender";
import { escapeHtml } from "../notifications/email-templates";
import { emailsMatch } from "./contact-email";
import { CreateOrganizationDto, RequestResumeLinkDto, ResumeSetupDto, SaveSalesforceCredentialsDto, VerifyEmailDto } from "./dto";
import { ONBOARDING_EMAIL_SENDER } from "./onboarding-mailer";
import { resolveSetupStep, SetupStep } from "./setup-step";
import { env } from "../common/env";

/** Scopes needed beyond staff-login's "id api" — refresh_token/offline_access lets the wizard persist a reusable connection instead of a one-time login. */
const ONBOARDING_OAUTH_SCOPE = "id api refresh_token";

/** One answer for every reason a resume request finds nothing: it must not tell a stranger which of them it was. */
const NO_UNFINISHED_SETUP = "No unfinished setup was found for that identifier and email.";
const RESUME_LINK_RECENT = "A link was emailed recently. Check your inbox and spam folder, or try again in a few minutes.";
const RESUME_LINK_INVALID = "This link is invalid or has expired. Enter your identifier and email on the setup page to get a new one.";
const EMAIL_NOT_SENT = "We couldn't send the email right now. Try again in a minute.";
const EMAIL_UNCONFIRMED = "We couldn't confirm the email was sent. Check your inbox, or try again in a few minutes.";

/** The Salesforce callout behind the email sender has no deadline of its own, and a person is waiting on the response. */
const EMAIL_DEADLINE_MS = 10_000;

/** `unconfirmed`: the send was still running at the deadline, so the message may yet arrive. */
type DeliveryOutcome = "sent" | "failed" | "unconfirmed";

export interface OrganizationStatusDto {
  id: string;
  name: string;
  slug: string;
  connectionStatus: OrganizationRecord["connectionStatus"];
  connectionError: string | null;
  metadataDeployedAt: string | null;
  /** Until the sign-up contact confirms their email the wizard cannot connect Salesforce. */
  emailVerified: boolean;
  /** Where the confirmation link was sent, partly hidden (j***@example.com). Only on the status read, and only while unverified. */
  contactEmailMasked?: string | null;
  /**
   * Every callback URL the tenant's Connected App must list (onboarding handshake + staff login) —
   * always the server's actual configured values, never guessed on the frontend.
   */
  salesforceCallbackUrls: string[];
  /** The wizard screen this setup should continue on (see resolveSetupStep), so a returning person lands where they left off. */
  setupStep: SetupStep;
  /** Both halves of the Connected App credentials are stored. The Consumer Secret itself is never returned. */
  credentialsSaved: boolean;
  /** The Connected App's Consumer Key — its OAuth client id, not a secret — so the wizard can show and pre-fill it. */
  consumerKey: string | null;
  /** The Salesforce login URL the credentials are used against (always a Salesforce domain, see SaveSalesforceCredentialsDto). */
  loginUrl: string;
}

/** Returned once, at creation or when a setup is resumed: the wizard presents it on every later step (see OnboardingTokenGuard). */
export interface CreatedOrganizationDto extends OrganizationStatusDto {
  onboardingToken: string;
}

@Injectable()
export class OnboardingService {
  private readonly logger = new Logger(OnboardingService.name);

  constructor(
    @Inject(ORGANIZATION_REPOSITORY) private readonly organizations: OrganizationRepository,
    @Inject(STAFF_OAUTH_STATE_REPOSITORY) private readonly oauthStates: StaffOAuthStateRepository,
    @Inject(STAFF_USER_REPOSITORY) private readonly staffUsers: StaffUserRepository,
    @Inject(STAFF_ASSIGNMENT_REPOSITORY) private readonly assignments: StaffAssignmentRepository,
    @Inject(SALESFORCE_IDENTITY_PROVIDER_FACTORY) private readonly identityProviders: SalesforceIdentityProviderFactory,
    @Inject(TENANT_METADATA_DEPLOYER) private readonly deployMetadata: TenantMetadataDeployer,
    // Not EMAIL_SENDER: onboarding mail is sent through a platform-pinned tenant, never the request's (see OnboardingMailer).
    @Inject(ONBOARDING_EMAIL_SENDER) private readonly emailSender: EmailSender,
  ) {}

  async createOrganization(dto: CreateOrganizationDto): Promise<CreatedOrganizationDto> {
    // Only its hash is stored — the plaintext exists in this response and the creator's browser.
    const onboardingToken = randomBytes(32).toString("hex");
    const verificationToken = randomBytes(32).toString("hex");
    // The repository checks the shared company/dealer subdomain namespace atomically with the insert.
    try {
      const org = await this.organizations.create({
        name: dto.name,
        slug: dto.slug,
        onboardingTokenHash: sha256Hex(onboardingToken),
        contactEmail: dto.adminEmail,
        emailVerificationTokenHash: sha256Hex(verificationToken),
      });
      this.logger.log(JSON.stringify({ event: "onboarding_organization_created", organizationId: org.id }));
      await this.sendVerificationEmail(org, dto.adminEmail, verificationToken);
      return { ...toStatusDto(org), onboardingToken };
    } catch (err) {
      if (err instanceof OrganizationSlugTakenError) {
        throw new ConflictException(`The identifier "${dto.slug}" is already taken. Choose another.`);
      }
      throw err;
    }
  }

  holdsSetupToken(organizationId: string, token: string): Promise<boolean> {
    return this.organizations.matchesOnboardingToken(organizationId, sha256Hex(token));
  }

  /** Confirms the emailed link. Single-use and expiring; a wrong or stale link is refused the same way. */
  async verifyEmail(dto: VerifyEmailDto): Promise<{ verified: true }> {
    if (!(await this.organizations.verifyEmail(dto.organizationId, sha256Hex(dto.token)))) {
      throw new BadRequestException("This verification link is invalid or has expired. Request a new one from the setup page.");
    }
    this.logger.log(JSON.stringify({ event: "onboarding_email_verified", organizationId: dto.organizationId }));
    return { verified: true };
  }

  /**
   * Issues a fresh link (invalidating the previous one) for a wizard session that still holds the setup token.
   * Unlike sign-up, a resend is the user asking for the email, so a send that did not go out is reported, not swallowed.
   */
  async resendVerification(organizationId: string): Promise<void> {
    const org = await this.getOrganizationOrThrow(organizationId);
    if (org.emailVerified) return;
    const email = await this.organizations.findContactEmail(org.id);
    if (!email) {
      throw new ConflictException("No email address is on file for this sign-up. Start again from the beginning with your work email.");
    }
    const verificationToken = randomBytes(32).toString("hex");
    await this.organizations.saveEmailVerificationToken(org.id, sha256Hex(verificationToken));
    if ((await this.sendVerificationEmail(org, email, verificationToken)) !== "sent") {
      throw new ServiceUnavailableException(EMAIL_NOT_SENT);
    }
  }

  /**
   * Emails a single-use link that resumes an INCOMPLETE setup, to the address the sign-up stored — never the one typed
   * here. The identifier and email are not secrets (one is a public subdomain label, the other is guessable), so knowing
   * them gets nothing but a message in the owner's mailbox: no token and no detail comes back. Every refusal that would
   * reveal whether a setup exists answers the same 404.
   */
  async requestResumeLink(dto: RequestResumeLinkDto): Promise<void> {
    const org = await this.organizations.findIncompleteBySlug(dto.slug);
    const storedEmail = org?.contactEmail;
    if (!org || !storedEmail || !emailsMatch(storedEmail, dto.adminEmail)) {
      throw new NotFoundException(NO_UNFINISHED_SETUP);
    }

    const token = randomBytes(32).toString("hex");
    const tokenHash = sha256Hex(token);
    const issued = await this.organizations.issueResumeLink({ organizationId: org.id, tokenHash });
    if (issued === "unavailable") throw new NotFoundException(NO_UNFINISHED_SETUP);
    if (issued !== "issued") {
      this.logger.warn(JSON.stringify({ event: "onboarding_resume_link_blocked", organizationId: org.id, reason: issued }));
      throw new HttpException(RESUME_LINK_RECENT, HttpStatus.TOO_MANY_REQUESTS);
    }

    const delivery = await this.sendResumeEmail(org, storedEmail, token);
    if (delivery === "failed") {
      // Nobody can have received this link: drop it so the failed attempt doesn't use up the interval or the cap.
      await this.organizations.discardResumeLink(tokenHash);
      throw new ServiceUnavailableException(EMAIL_NOT_SENT);
    }
    if (delivery === "unconfirmed") {
      // The send is still running and may yet arrive. Keep the link so it works if it does, and so the interval and
      // the cap still count it.
      this.logger.warn(JSON.stringify({ event: "onboarding_resume_email_unconfirmed", organizationId: org.id }));
      throw new ServiceUnavailableException(EMAIL_UNCONFIRMED);
    }
    this.logger.log(JSON.stringify({ event: "onboarding_resume_link_issued", organizationId: org.id }));
  }

  /**
   * Redeems the emailed link and hands the browser that presents it a fresh setup token. That token replaces every
   * earlier one (see redeemResumeLink), so a squatter's — or the owner's other browser's — session ends. One answer for
   * every reason a link can fail, so a wrong guess learns nothing.
   */
  async resumeSetup(dto: ResumeSetupDto): Promise<CreatedOrganizationDto> {
    const onboardingToken = randomBytes(32).toString("hex");
    const redeemed = await this.organizations.redeemResumeLink({
      organizationId: dto.organizationId,
      tokenHash: sha256Hex(dto.token),
      setupTokenHash: sha256Hex(onboardingToken),
    });
    if (!redeemed) throw new BadRequestException(RESUME_LINK_INVALID);
    this.logger.log(JSON.stringify({ event: "onboarding_resumed", organizationId: dto.organizationId }));
    return { ...toStatusDto(await this.getOrganizationOrThrow(dto.organizationId)), onboardingToken };
  }

  async saveSalesforceCredentials(organizationId: string, dto: SaveSalesforceCredentialsDto): Promise<OrganizationStatusDto> {
    const org = await this.getOrganizationOrThrow(organizationId);
    this.assertEmailVerified(org);
    // The wizard is public and keyed only by organization id — it may finish a connection, never
    // re-point a live one. Changing a connected tenant's Connected App is an authenticated admin action.
    if (org.connectionStatus === "connected") {
      throw new ConflictException("This organization is already connected to Salesforce. Contact your administrator to change its Connected App.");
    }
    await this.organizations.saveSalesforceCredentials(org.id, {
      consumerKey: dto.consumerKey,
      consumerSecret: dto.consumerSecret,
      loginUrl: dto.loginUrl,
    });
    return toStatusDto((await this.organizations.findById(org.id))!);
  }

  /** Redirect target for the wizard's "Authorize with Salesforce" step. */
  async buildAuthorizationUrl(organizationId: string): Promise<string> {
    const org = await this.getOrganizationOrThrow(organizationId);
    this.assertEmailVerified(org);
    const identityProvider = await this.identityProviders(org.id, "onboarding");
    if (!identityProvider) {
      throw new BadRequestException("Save this organization's Salesforce Connected App credentials before connecting.");
    }

    const codeVerifier = identityProvider.generateCodeVerifier();
    const state = randomBytes(24).toString("hex");
    await this.oauthStates.save({
      state,
      codeVerifier,
      expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
      organizationId: org.id,
      purpose: "onboarding",
    });
    return identityProvider.buildAuthorizationUrl(state, codeVerifier, ONBOARDING_OAUTH_SCOPE);
  }

  /**
   * Completes the OAuth handshake, persists the connection, and kicks off the TDM
   * metadata deploy in the background — this must return quickly since it's the
   * tail end of a browser redirect, not a long-held request. Deploy progress is
   * surfaced separately via getStatus() polling. Once an org has been identified from
   * `state`, every outcome (success or failure) redirects to that org's /connecting
   * screen — it polls getStatus() and already renders connectionError correctly, so
   * failures shouldn't bounce the user back to a blank "start over" screen and lose
   * their already-saved credentials.
   */
  async handleCallback(code: string, state: string): Promise<{ organizationId: string } | { error: string }> {
    const consumed = await this.oauthStates.consume(state, "onboarding");
    if (!consumed) {
      return { error: "invalid_state" };
    }

    const org = await this.getOrganizationOrThrow(consumed.organizationId);
    const identityProvider = await this.identityProviders(org.id, "onboarding");
    if (!identityProvider) {
      await this.organizations.recordConnectionError(org.id, "Connected App credentials are missing. Save them and try again.");
      return { organizationId: org.id };
    }

    let result;
    try {
      result = await identityProvider.exchangeCodeForConnection(code, consumed.codeVerifier);
    } catch (err) {
      this.logger.error(
        JSON.stringify({ event: "onboarding_oauth_exchange_failed", organizationId: org.id, errorCode: errorCodeOf(err) }),
      );
      await this.organizations.recordConnectionError(org.id, "Couldn't complete the Salesforce authorization. Please try again.");
      return { organizationId: org.id };
    }

    // A tenant is bound to the first Salesforce org it connects: its staff, bookings and customers
    // live there. Authorizing a different org would silently mix two orgs' ids in one tenant, so
    // that is refused — a company moving to a new org is onboarded as a new company.
    if (org.sfOrgId && org.sfOrgId !== result.salesforceOrgId) {
      this.logger.warn(JSON.stringify({ event: "onboarding_org_mismatch", organizationId: org.id }));
      await this.organizations.recordConnectionError(
        org.id,
        "You authorized a different Salesforce org than the one this company is linked to. Sign in to the original org, or onboard the new org as a new company.",
      );
      return { organizationId: org.id };
    }

    await this.organizations.saveConnectionResult(org.id, {
      refreshToken: result.refreshToken,
      instanceUrl: result.instanceUrl,
      sfOrgId: result.salesforceOrgId,
    });
    this.logger.log(JSON.stringify({ event: "onboarding_connected", organizationId: org.id }));

    // Identity only — the connecting user's access is the Company Admin assignment granted
    // once the metadata deploy has created Staff_Assignment__c in their org.
    await this.staffUsers.upsertFromIdentity({
      organizationId: org.id,
      salesforceUserId: result.identity.salesforceUserId,
      email: result.identity.email,
      name: result.identity.displayName,
    });
    const connectingUserId = result.identity.salesforceUserId;

    // Fire-and-forget, but never allowed to escape as an unhandled rejection — Node kills the
    // entire process on one of those by default, which would take down every tenant's traffic
    // over one org's deploy failure. deployMetadataInBackground already catches everything it
    // can attribute to a cause; this is the last-resort net for anything that still slips out
    // (e.g. the error-recording write itself failing).
    runInBackground(this.deployMetadataInBackground(org.id, connectingUserId)).catch((err) => {
      this.logger.error(
        JSON.stringify({ event: "onboarding_metadata_deploy_unhandled", organizationId: org.id, errorCode: errorCodeOf(err) }),
      );
    });

    return { organizationId: org.id };
  }

  /**
   * Salesforce redirects back with `error`/`error_description` instead of `code` when
   * authorization is denied or blocked (e.g. access_denied, or a cross-org OAuth block) —
   * a normal outcome of the handshake, not a malformed request. Still consumes the state
   * (single-use, same as the success path) and records the reason against the org so the
   * wizard's polling screen surfaces it instead of leaving the org stuck in "pending"
   * with an orphaned, unconsumed OAuth state forever.
   */
  async recordAuthorizationDenied(state: string, message: string): Promise<{ organizationId: string } | { error: string }> {
    const consumed = await this.oauthStates.consume(state, "onboarding");
    if (!consumed) {
      return { error: "invalid_state" };
    }
    await this.organizations.recordConnectionError(consumed.organizationId, message);
    this.logger.warn(
      JSON.stringify({ event: "onboarding_oauth_denied", organizationId: consumed.organizationId, reason: message }),
    );
    return { organizationId: consumed.organizationId };
  }

  async getStatus(organizationId: string): Promise<OrganizationStatusDto> {
    const org = await this.getOrganizationOrThrow(organizationId);
    if (org.emailVerified) return toStatusDto(org);
    const contactEmail = await this.organizations.findContactEmail(org.id);
    return { ...toStatusDto(org), contactEmailMasked: contactEmail ? maskEmail(contactEmail) : null };
  }

  /**
   * Public, unauthenticated check the Admin Console's pre-login screen uses to decide
   * whether to show a "connect your Salesforce org" banner for one tenant (by `slug`,
   * else the company address's tenant). Keyed off whether anyone can actually sign in — the
   * first Company Admin assignment is granted with the metadata deploy — not whether the
   * org merely reached "connected".
   * An unknown or unidentified tenant reports no setup need — a fresh company starts
   * the wizard from the login page's own "new company" entry point instead.
   */
  async getSetupStatus(slug?: string): Promise<{ needsSetup: boolean }> {
    const org = slug
      ? await this.organizations.findBySlug(slug)
      : await this.findHostOrganization();
    if (!org) return { needsSetup: false };
    return { needsSetup: !org.metadataDeployedAt };
  }

  /**
   * Reports the Company Admin granted after the metadata deploy (the connecting Salesforce
   * user). Never re-derives identity from the stored refresh token — that secret stays
   * inside the adapter layer.
   */
  async completeOnboarding(organizationId: string): Promise<{ staffUserId: string; email: string; name: string }> {
    const org = await this.getOrganizationOrThrow(organizationId);
    if (org.connectionStatus !== "connected" || !org.hasRefreshToken) {
      throw new BadRequestException("Connect this organization's Salesforce org before provisioning an admin.");
    }
    if (!org.metadataDeployedAt) {
      throw new BadRequestException("Setup of this organization's Salesforce org hasn't finished yet.");
    }

    const [grant] = await TenantContext.run(() => this.assignments.findAll({ role: "Company_Admin" }), org.id);
    const admin = grant ? await this.staffUsers.findBySalesforceUserId(org.id, grant.userId) : null;
    if (!admin) {
      throw new ConflictException("No administrator was provisioned for this organization. Reconnect Salesforce to provision one.");
    }
    return { staffUserId: admin.id, email: admin.email, name: admin.name };
  }

  private async findHostOrganization(): Promise<OrganizationRecord | null> {
    const hostOrganizationId = TenantContext.hostOrganizationId();
    return hostOrganizationId ? this.organizations.findById(hostOrganizationId) : null;
  }

  private async deployMetadataInBackground(organizationId: string, connectingUserId: string): Promise<void> {
    try {
      const result = await this.deployMetadata(organizationId);
      if (!result.success) {
        const summary = result.failures.map((f) => `${f.fullName}: ${f.problem}`).join("; ") || "Deploy did not succeed.";
        await this.organizations.recordMetadataDeployError(organizationId, summary);
        this.logger.warn(JSON.stringify({ event: "onboarding_metadata_deploy_failed", organizationId, summary }));
        return;
      }
      // Runs outside any request, so the tenant is pinned explicitly for the Salesforce write.
      await TenantContext.run(() => this.grantFirstCompanyAdmin(organizationId, connectingUserId), organizationId);
      await this.organizations.markMetadataDeployed(organizationId);
      this.logger.log(JSON.stringify({ event: "onboarding_metadata_deployed", organizationId }));
    } catch (err) {
      await this.organizations.recordMetadataDeployError(organizationId, (err as Error).message);
      this.logger.error(
        JSON.stringify({ event: "onboarding_metadata_deploy_error", organizationId, reason: (err as Error).message }),
      );
    }
  }

  /**
   * The connecting user becomes the tenant's Company Admin — only while it has none, so
   * reconnecting (e.g. after a revoked token) never grants a second user the whole company.
   */
  private async grantFirstCompanyAdmin(organizationId: string, userId: string): Promise<void> {
    const existing = await this.assignments.findAll({ role: "Company_Admin" });
    if (existing.length > 0) return;
    try {
      const saved = await this.assignments.save(StaffAssignment.create({ userId, role: "Company_Admin" }));
      this.logger.log(JSON.stringify({ event: "onboarding_admin_provisioned", organizationId, assignmentId: saved.id }));
    } catch (err) {
      // A concurrent reconnect already granted it.
      if (!(err instanceof StaffAssignmentConflictError)) throw err;
    }
  }

  private assertEmailVerified(org: OrganizationRecord): void {
    if (!org.emailVerified) {
      throw new ForbiddenException("Confirm your email address first — check your inbox for the verification link.");
    }
  }

  /** Best effort: a mail outage must not lose the sign-up — the wizard offers a resend. */
  private sendVerificationEmail(org: OrganizationRecord, to: string, token: string): Promise<DeliveryOutcome> {
    const link = wizardLink("verify", org.id, token);
    return this.deliver(org.id, "onboarding_verification_email_failed", {
      to,
      subject: "Confirm your email to finish setting up your dealership",
      html: `<p>Thanks for signing up <strong>${escapeHtml(org.name)}</strong>.</p><p><a href="${link}">Confirm your email address</a> to continue connecting Salesforce. The link works for 24 hours.</p><p>If you did not sign up, ignore this email and nothing will be created.</p>`,
      plainText: `Confirm your email to continue setting up ${org.name}: ${link}\nThe link works for 24 hours. If you did not sign up, ignore this email.`,
    });
  }

  /**
   * The emailed way back into an unfinished setup. It names the company by its identifier, not its name: the name is free
   * text typed by whoever signed up, and this mail goes to a mailbox that person may not own.
   */
  private sendResumeEmail(org: { id: string; slug: string }, to: string, token: string): Promise<DeliveryOutcome> {
    const link = wizardLink("continue", org.id, token);
    const minutes = Math.round(RESUME_LINK_TTL_MS / 60_000);
    return this.deliver(org.id, "onboarding_resume_email_failed", {
      to,
      subject: "Continue setting up your dealership",
      html: `<p>We received a request to continue setting up <strong>${escapeHtml(org.slug)}</strong>.</p><p><a href="${link}">Continue your setup</a></p><p>Open the link on the device where you want to continue. It works once, for ${minutes} minutes. Continuing in a new browser stops the setup in any other browser.</p><p>If you did not ask for this email, you can ignore it and nothing will change.</p>`,
      plainText: `Continue setting up ${org.slug}: ${link}\nOpen the link on the device where you want to continue. It works once, for ${minutes} minutes. Continuing in a new browser stops the setup in any other browser.\nIf you did not ask for this email, you can ignore it and nothing will change.`,
    });
  }

  /**
   * Sends an onboarding email within a deadline and records — by event and organization id only — one that failed.
   * Running past the deadline does not stop the send, so that outcome is reported apart from a failure: the caller
   * cannot tell the message will not arrive.
   */
  private async deliver(organizationId: string, failureEvent: string, message: EmailMessage): Promise<DeliveryOutcome> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"unconfirmed">((resolve) => {
      timer = setTimeout(() => resolve("unconfirmed"), EMAIL_DEADLINE_MS);
    });
    const send = (async () => this.emailSender.send(message))().then(
      (delivered): DeliveryOutcome => (delivered ? "sent" : "failed"),
      (): DeliveryOutcome => "failed",
    );
    let outcome: DeliveryOutcome;
    try {
      outcome = await Promise.race([send, deadline]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome === "failed") {
      this.logger.error(JSON.stringify({ event: failureEvent, organizationId }));
    }
    return outcome;
  }

  private async getOrganizationOrThrow(organizationId: string): Promise<OrganizationRecord> {
    const org = await this.organizations.findById(organizationId);
    if (!org) {
      throw new NotFoundException("Organization not found.");
    }
    return org;
  }
}

/** "jane.doe@example.com" -> "j***@example.com": enough for the owner to recognise the mailbox, not to harvest it. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/** A link into the wizard. Its fragment carries the organization and a single-use token — a fragment never reaches a server log or a Referer header. */
function wizardLink(page: "verify" | "continue", organizationId: string, token: string): string {
  return `${env.adminWebOrigin}/onboarding/${page}#org=${organizationId}&token=${token}`;
}

function toStatusDto(org: OrganizationRecord): OrganizationStatusDto {
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    connectionStatus: org.connectionStatus,
    connectionError: org.connectionError,
    metadataDeployedAt: org.metadataDeployedAt ? org.metadataDeployedAt.toISOString() : null,
    emailVerified: org.emailVerified,
    salesforceCallbackUrls: [env.sfOnboardingRedirectUri, env.sfOAuthRedirectUri],
    setupStep: resolveSetupStep(org),
    credentialsSaved: Boolean(org.sfConsumerKey) && org.hasConsumerSecret,
    consumerKey: org.sfConsumerKey,
    loginUrl: org.sfLoginUrl,
  };
}
