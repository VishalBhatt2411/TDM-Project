// The setup token the API issues when the wizard creates a company (and again each time an emailed
// resume link is redeemed). Every later wizard step needs it (an organization id alone opens
// nothing), so it is kept in this browser — localStorage rather than sessionStorage, so a closed tab
// or the Salesforce round-trip doesn't strand a half-finished setup. Storage is the source of truth:
// another tab may replace a token (resuming rotates it) or forget it, and this tab must follow.
// Storage can be unavailable (private mode, blocked site data, full); the wizard then works for the
// current page only, from this page's own copy.
//
// No imports: the test suite loads this file on its own.

/** A string per id in localStorage, with this page's own copy used only where storage can't serve it. */
function createStore(keyPrefix: string) {
  const memory = new Map<string, string>();
  // Ids whose latest value storage refused: nothing but memory holds them.
  const unsaved = new Set<string>();
  return {
    remember(id: string, value: string): void {
      memory.set(id, value);
      try {
        localStorage.setItem(keyPrefix + id, value);
        unsaved.delete(id);
      } catch {
        unsaved.add(id);
      }
    },
    // Storage first: a copy in memory would hide a value another tab has since replaced or removed.
    read(id: string): string | undefined {
      if (!unsaved.has(id)) {
        try {
          return localStorage.getItem(keyPrefix + id) ?? undefined;
        } catch {
          // Unreadable: fall back to this page's copy.
        }
      }
      return memory.get(id);
    },
    forget(id: string): void {
      memory.delete(id);
      unsaved.delete(id);
      try {
        localStorage.removeItem(keyPrefix + id);
      } catch {
        // Nothing stored.
      }
    },
  };
}

const tokens = createStore("tdm.onboarding-token.");
// Which setup this browser started for an identifier, so the sign-up form can continue it without an
// email. Not a secret and it opens nothing by itself: the API still wants the token above.
const organizations = createStore("tdm.onboarding-org.");

export function rememberOnboardingToken(organizationId: string, token: string): void {
  tokens.remember(organizationId, token);
}

export function onboardingTokenFor(organizationId: string): string | undefined {
  return tokens.read(organizationId);
}

/** Setup is finished — the token has no further use in this browser. */
export function forgetOnboardingToken(organizationId: string): void {
  tokens.forget(organizationId);
}

/** Removes the stored token only if it still equals `token`: another tab may have stored a newer one since. */
export function forgetOnboardingTokenIf(organizationId: string, token: string): void {
  if (tokens.read(organizationId) === token) tokens.forget(organizationId);
}

export function rememberOnboardingOrganization(slug: string, organizationId: string): void {
  organizations.remember(slug, organizationId);
}

export function onboardingOrganizationFor(slug: string): string | undefined {
  return organizations.read(slug);
}

export function forgetOnboardingOrganization(slug: string): void {
  organizations.forget(slug);
}
