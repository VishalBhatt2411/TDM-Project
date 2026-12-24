// Where the setup wizard's pages live and what the links emailed into it look like. Pure: no imports.

/** The wizard page a setup has reached. The API derives it from what is stored for the company (never from the browser). */
export type SetupStep = "connected_app" | "credentials" | "connecting";

/** The wizard page a setup continues on. */
export function onboardingStepRoute(organizationId: string, step: SetupStep): string {
  switch (step) {
    case "connected_app":
      return `/onboarding/${organizationId}/connected-app`;
    case "credentials":
      return `/onboarding/${organizationId}/credentials`;
    case "connecting":
      return `/onboarding/${organizationId}/connecting`;
    default:
      // A step this build doesn't know (newer API): the first step is always safe to land on.
      return `/onboarding/${organizationId}/connected-app`;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

/** What an emailed wizard link (confirm email, continue setup) carries in its URL fragment: `#org=<id>&token=<token>`. */
export interface EmailedLink {
  organizationId: string;
  token: string;
}

/** The fragment's values as found; empty strings for what is missing. Check them with `isWellFormedEmailedLink`. */
export function readEmailedLink(hash: string): EmailedLink {
  const params = new URLSearchParams(hash.slice(1));
  return { organizationId: params.get("org") ?? "", token: params.get("token") ?? "" };
}

export function isWellFormedEmailedLink(link: EmailedLink): boolean {
  return UUID_PATTERN.test(link.organizationId) && TOKEN_PATTERN.test(link.token);
}
