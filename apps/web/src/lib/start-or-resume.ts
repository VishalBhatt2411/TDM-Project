// The sign-up form's decision table: continue a setup this browser holds, else create, else email a resume link.
// The collaborators are passed in so the control flow can be tested without a browser or the API.
//
// No imports: the test suite loads this file on its own.

export type SetupOutcome<Org> =
  | { outcome: "created"; organization: Org }
  | { outcome: "continued_here"; organization: Org }
  | { outcome: "resume_link_sent" };

export interface SetupInput {
  name: string;
  slug: string;
  adminEmail: string;
}

export interface StartOrResumeDeps<Org> {
  /** The setup this browser holds for `slug`: its id and the key stored for it; undefined when there is none. */
  heldSetup(slug: string): { organizationId: string; token: string } | undefined;
  readStatus(organizationId: string): Promise<Org>;
  /** Drops the key that was sent (only if it is still the stored one) and the identifier hint. */
  forget(slug: string, organizationId: string, sentToken: string): void;
  create(input: SetupInput): Promise<Org>;
  requestLink(input: { slug: string; adminEmail: string }): Promise<void>;
  /** The HTTP status of a failed call; undefined for a network failure. */
  statusOf(error: unknown): number | undefined;
}

/**
 * The setup this browser already holds the key to for `slug`, or undefined when there is none. A key the API no longer
 * accepts (HTTP 404: another browser took the setup over) is dropped; any other failure only means this shortcut isn't
 * available right now, and the caller carries on without it.
 */
async function setupHeldHere<Org>(slug: string, deps: StartOrResumeDeps<Org>): Promise<Org | undefined> {
  const held = deps.heldSetup(slug);
  if (!held) return undefined;
  try {
    return await deps.readStatus(held.organizationId);
  } catch (error) {
    if (deps.statusOf(error) === 404) deps.forget(slug, held.organizationId, held.token);
    return undefined;
  }
}

export async function startOrResume<Org>(input: SetupInput, deps: StartOrResumeDeps<Org>): Promise<SetupOutcome<Org>> {
  const heldHere = await setupHeldHere(input.slug, deps);
  if (heldHere) return { outcome: "continued_here", organization: heldHere };

  try {
    return { outcome: "created", organization: await deps.create(input) };
  } catch (createError) {
    if (deps.statusOf(createError) !== 409) throw createError;
    try {
      await deps.requestLink({ slug: input.slug, adminEmail: input.adminEmail });
      return { outcome: "resume_link_sent" };
    } catch (resumeError) {
      throw deps.statusOf(resumeError) === 404 ? createError : resumeError;
    }
  }
}
