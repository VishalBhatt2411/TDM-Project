import { errorStatus } from "@/lib/api-error";
import { onboardingApiClient } from "@/lib/onboarding-api-client";
import { startOrResume, type SetupOutcome } from "@/lib/start-or-resume";
import type { SetupStep } from "@/lib/onboarding-routes";
import {
  forgetOnboardingOrganization,
  forgetOnboardingTokenIf,
  onboardingOrganizationFor,
  onboardingTokenFor,
  rememberOnboardingOrganization,
  rememberOnboardingToken,
} from "@/lib/onboarding-session";

/** Every step after creation proves it's the same wizard with the setup token issued then. */
function setupHeaders(organizationId: string) {
  const token = onboardingTokenFor(organizationId);
  return token ? { "X-Onboarding-Token": token } : {};
}

export type OrganizationConnectionStatus = "pending" | "connected" | "error";

export interface OrganizationStatusDto {
  id: string;
  name: string;
  slug: string;
  connectionStatus: OrganizationConnectionStatus;
  connectionError: string | null;
  metadataDeployedAt: string | null;
  /** False until the sign-up email's link is opened; the credentials step is blocked until then. */
  emailVerified: boolean;
  /** Where the confirmation link was sent, partly hidden (j***@example.com); only present while unverified. */
  contactEmailMasked?: string | null;
  /** Register all of these on the Connected App (one per line in Salesforce's Callback URL box). */
  salesforceCallbackUrls: string[];
  /** The wizard page this setup is at, from what is stored for the company: the page to continue on. */
  setupStep: SetupStep;
  /** Both the Consumer Key and the Consumer Secret are stored. The secret itself is never returned. */
  credentialsSaved: boolean;
  /** The saved Consumer Key (the OAuth client id, not a secret); null until credentials are saved. */
  consumerKey: string | null;
  /** The saved Salesforce login page (a Salesforce domain); the default login page until one is set. */
  loginUrl: string;
}

/** The sign-up and resume responses: the status plus the setup token, which only these responses ever carry. */
type SetupSessionResponse = OrganizationStatusDto & { onboardingToken: string };

/** Keeps this browser's key to the setup (and the identifier hint that lets the sign-up form continue it); returns the status without the key. */
function keepSetupSession({ onboardingToken, ...status }: SetupSessionResponse): OrganizationStatusDto {
  rememberOnboardingToken(status.id, onboardingToken);
  rememberOnboardingOrganization(status.slug, status.id);
  return status;
}

export interface OnboardingSetupStatus {
  needsSetup: boolean;
}

/** Backs the Admin Console pre-login "connect your Salesforce org" banner for one company (by slug, else the current address). */
export async function getOnboardingSetupStatus(organizationSlug?: string): Promise<OnboardingSetupStatus> {
  const { data } = await onboardingApiClient.get<OnboardingSetupStatus>("/onboarding/status", {
    params: organizationSlug ? { org: organizationSlug } : undefined,
  });
  return data;
}

export async function createOrganization(input: { name: string; slug: string; adminEmail: string }): Promise<OrganizationStatusDto> {
  const { data } = await onboardingApiClient.post<SetupSessionResponse>("/onboarding/organizations", input);
  return keepSetupSession(data);
}

/**
 * Emails a single-use link to the address registered for an unfinished setup. Rejects with HTTP 404 when no
 * unfinished setup matches the identifier and email (the same answer for every reason, so it reveals nothing).
 */
export async function requestResumeLink(input: { slug: string; adminEmail: string }): Promise<void> {
  await onboardingApiClient.post("/onboarding/resume-link", input);
}

/** Redeems an emailed resume link: this browser becomes the one that holds the setup (every other browser's key stops working). */
export async function resumeSetup(input: { organizationId: string; token: string }): Promise<OrganizationStatusDto> {
  const { data } = await onboardingApiClient.post<SetupSessionResponse>("/onboarding/resume", input);
  return keepSetupSession(data);
}

/** Confirms the emailed link's organization + single-use token. */
export async function verifyOrganizationEmail(input: { organizationId: string; token: string }): Promise<void> {
  await onboardingApiClient.post("/onboarding/verify-email", input);
}

export async function resendVerificationEmail(organizationId: string): Promise<void> {
  await onboardingApiClient.post(`/onboarding/${organizationId}/resend-verification`, undefined, {
    headers: setupHeaders(organizationId),
  });
}

/** A wizard step opened without this browser's setup token (another browser, cleared storage) can't continue. */
export function hasOnboardingSession(organizationId: string): boolean {
  return !!onboardingTokenFor(organizationId);
}

export async function saveSalesforceCredentials(
  organizationId: string,
  input: { consumerKey: string; consumerSecret: string; loginUrl?: string },
): Promise<OrganizationStatusDto> {
  const { data } = await onboardingApiClient.post<OrganizationStatusDto>(
    `/onboarding/${organizationId}/salesforce-credentials`,
    input,
    { headers: setupHeaders(organizationId) },
  );
  return data;
}

/** Salesforce's hosted authorization page for this organization's Connected App — the browser navigates there. */
export async function getSalesforceAuthorizeUrl(organizationId: string): Promise<string> {
  const { data } = await onboardingApiClient.post<{ authorizationUrl: string }>(
    `/onboarding/${organizationId}/salesforce/authorize`,
    undefined,
    { headers: setupHeaders(organizationId) },
  );
  return data.authorizationUrl;
}

export async function getOrganizationStatus(organizationId: string): Promise<OrganizationStatusDto> {
  const { data } = await onboardingApiClient.get<OrganizationStatusDto>(`/onboarding/${organizationId}/status`, {
    headers: setupHeaders(organizationId),
  });
  return data;
}

/** What the sign-up form's Continue did. */
export type StartOrResumeResult = SetupOutcome<OrganizationStatusDto>;

/**
 * The sign-up form's Continue. A setup this browser already holds the key to is simply continued, with no email. Otherwise
 * the company is created; and when the identifier is already registered, an email with a link to resume it is sent if the
 * identifier and email match an unfinished setup. When nothing unfinished matches, the identifier really is taken (or the
 * email differs), so the original conflict is what the person sees. Any other failure is thrown as it is. The decisions
 * live in lib/start-or-resume; this binds them to the browser's stored key and the API calls.
 */
export function startOrResumeSetup(input: { name: string; slug: string; adminEmail: string }): Promise<StartOrResumeResult> {
  return startOrResume(input, {
    heldSetup: (slug) => {
      const organizationId = onboardingOrganizationFor(slug);
      const token = organizationId ? onboardingTokenFor(organizationId) : undefined;
      return organizationId && token ? { organizationId, token } : undefined;
    },
    readStatus: getOrganizationStatus,
    forget: (slug, organizationId, sentToken) => {
      // Only the key that was rejected: another tab may have stored a newer one while the request was out.
      forgetOnboardingTokenIf(organizationId, sentToken);
      forgetOnboardingOrganization(slug);
    },
    create: createOrganization,
    requestLink: requestResumeLink,
    statusOf: errorStatus,
  });
}

export interface CompleteOnboardingResult {
  staffUserId: string;
  email: string;
  name: string;
}

export async function completeOnboarding(organizationId: string): Promise<CompleteOnboardingResult> {
  const { data } = await onboardingApiClient.post<CompleteOnboardingResult>(`/onboarding/${organizationId}/complete`, undefined, {
    headers: setupHeaders(organizationId),
  });
  return data;
}
