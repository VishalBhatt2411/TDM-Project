import { Organization, Prisma, PrismaClient } from "@prisma/client";
import { decryptSecret, encryptSecret } from "../crypto";

export type OrganizationConnectionStatus = "pending" | "connected" | "error";

/** Tenant metadata safe to hand to any caller — secrets never leave this repository in ciphertext or plaintext form. */
export interface OrganizationRecord {
  id: string;
  name: string;
  slug: string;
  sfConsumerKey: string | null;
  hasConsumerSecret: boolean;
  hasRefreshToken: boolean;
  sfInstanceUrl: string | null;
  sfLoginUrl: string;
  sfOrgId: string | null;
  connectionStatus: OrganizationConnectionStatus;
  connectionError: string | null;
  metadataDeployedAt: Date | null;
  encryptionKeyVersion: number;
  /** Whether the sign-up contact proved they own their mailbox — an unverified organization is never served as a tenant. */
  emailVerified: boolean;
  createdAt: Date;
}

/**
 * A minted Salesforce access token and what came with it, shared by every instance until `expiresAt`.
 * Deliberately the persistence-side twin of `SalesforceSession` in @tdm/salesforce-adapter: the domain package may
 * not carry Salesforce-specific types, and the adapters don't depend on each other. The wiring in
 * infrastructure.module.ts assigns one to the other, so a field added or renamed on only one side fails to compile.
 */
export interface SalesforceSession {
  accessToken: string;
  instanceUrl: string;
  salesforceOrgId: string;
  integrationUserId: string;
  expiresAt: Date;
}

/** Nulls the shared session — it belongs to the connection being replaced or rejected. */
const CLEAR_SESSION = { sfSessionEnc: null, sfSessionExpiresAt: null } as const;

/** Thrown by create() when another company already has the slug. */
export class OrganizationSlugTakenError extends Error {
  constructor(slug: string) {
    super(`The identifier "${slug}" is already taken.`);
    this.name = "OrganizationSlugTakenError";
  }
}

/** Decrypted Connected App material — only for adapter code that performs the OAuth exchange itself. */
export interface ConnectedAppCredentials {
  clientId: string;
  clientSecret: string;
  loginUrl: string;
}

export interface ConnectionCredentials extends ConnectedAppCredentials {
  refreshToken: string;
}

/**
 * Owns encryption of every per-tenant Salesforce secret (AES-256-GCM, see crypto.ts):
 * callers pass and receive plaintext only through the narrow load* methods, so no
 * service or controller ever handles ciphertext or the master key.
 */
/** How long a freshly issued onboarding setup token stays valid. */
export const ONBOARDING_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const onboardingTokenExpiry = (): Date => new Date(Date.now() + ONBOARDING_TOKEN_TTL_MS);

/** How long an emailed verification link works. */
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

/** How long an emailed resume link works. */
export const RESUME_LINK_TTL_MS = 60 * 60 * 1000;

/** Shortest gap between two resume links for one organization — a stranger who knows an identifier and email can't flood that mailbox. */
export const RESUME_LINK_MIN_INTERVAL_MS = 2 * 60 * 1000;

/** Most resume links that may be live (unspent and unexpired) at once for one organization. */
export const RESUME_LINK_MAX_OUTSTANDING = 3;

/** Outcome of asking for a resume link; "unavailable" covers an unknown organization and one that is already complete. */
export type ResumeLinkIssue = "issued" | "too_soon" | "too_many" | "unavailable";

export class OrganizationRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly masterKeyHex: string,
  ) {}

  async findById(id: string): Promise<OrganizationRecord | null> {
    const record = await this.prisma.organization.findUnique({ where: { id } });
    return record ? toRecord(record) : null;
  }

  async findBySlug(slug: string): Promise<OrganizationRecord | null> {
    const record = await this.prisma.organization.findUnique({ where: { slug: slug.toLowerCase() } });
    return record ? toRecord(record) : null;
  }

  /**
   * The organization registered under `slug` while its setup is INCOMPLETE (metadataDeployedAt is null — the same test
   * as the "needs setup" status). Null for an unknown identifier and for a finished organization alike.
   * `contactEmail` is for the caller to compare and to mail — never to put in a response.
   */
  async findIncompleteBySlug(slug: string): Promise<{ id: string; slug: string; contactEmail: string | null } | null> {
    return this.prisma.organization.findFirst({
      where: { slug: slug.toLowerCase(), metadataDeployedAt: null },
      select: { id: true, slug: true, contactEmail: true },
    });
  }

  /** Tenants that background jobs (reminders, follow-ups) must iterate over. */
  async listConnectedIds(): Promise<string[]> {
    const records = await this.prisma.organization.findMany({
      where: { connectionStatus: "connected", sfRefreshTokenEnc: { not: null } },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    return records.map((r) => r.id);
  }

  /** Every tenant, newest first — for the platform operator console. */
  async listAll(): Promise<OrganizationRecord[]> {
    const records = await this.prisma.organization.findMany({ orderBy: { createdAt: "desc" } });
    return records.map(toRecord);
  }

  /**
   * Drops the tenant's Salesforce connection and issues a new setup token, so its onboarding
   * wizard can run again. The Connected App credentials and the bound sfOrgId are kept (a
   * tenant only ever reconnects its own org); staff sessions are revoked, since nobody can
   * work against a disconnected org. Returns false when the organization doesn't exist.
   */
  async resetConnection(id: string, onboardingTokenHash: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.organization.updateMany({
        where: { id },
        data: {
          sfRefreshTokenEnc: null,
          ...CLEAR_SESSION,
          connectionStatus: "pending",
          connectionError: null,
          onboardingTokenHash,
          onboardingTokenExpiresAt: onboardingTokenExpiry(),
        },
      });
      if (count === 0) return false;
      await revokeStaffSessions(tx, id);
      return true;
    });
  }

  /**
   * Deletes the tenant and everything the platform stores for it (staff, OAuth states,
   * audit log cascade; staff refresh tokens have no relation, so they go explicitly). Its data in
   * Salesforce is untouched. Returns false when the organization doesn't exist.
   */
  async deleteOrganization(id: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const staff = await tx.staffUser.findMany({ where: { organizationId: id }, select: { id: true } });
      await tx.staffRefreshToken.deleteMany({ where: { staffUserId: { in: staff.map((s) => s.id) } } });
      const { count } = await tx.organization.deleteMany({ where: { id } });
      return count === 1;
    });
  }

  async create(input: {
    name: string;
    slug: string;
    onboardingTokenHash: string;
    contactEmail: string;
    emailVerificationTokenHash: string;
  }): Promise<OrganizationRecord> {
    const slug = input.slug.toLowerCase();
    try {
      const record = await this.prisma.organization.create({
        data: {
          name: input.name,
          slug,
          onboardingTokenHash: input.onboardingTokenHash,
          onboardingTokenExpiresAt: onboardingTokenExpiry(),
          contactEmail: input.contactEmail.toLowerCase(),
          emailVerificationTokenHash: input.emailVerificationTokenHash,
          emailVerificationExpiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS),
        },
      });
      return toRecord(record);
    } catch (err) {
      if (isUniqueViolation(err)) throw new OrganizationSlugTakenError(slug);
      throw err;
    }
  }

  /** The sign-up contact address — only for sending the verification mail, never exposed through a DTO. */
  async findContactEmail(id: string): Promise<string | null> {
    const record = await this.prisma.organization.findUnique({ where: { id }, select: { contactEmail: true } });
    return record?.contactEmail ?? null;
  }

  /** Replaces the pending verification link (a resend), so only the newest one works. */
  async saveEmailVerificationToken(id: string, tokenHash: string): Promise<void> {
    await this.prisma.organization.updateMany({
      where: { id, emailVerifiedAt: null },
      data: { emailVerificationTokenHash: tokenHash, emailVerificationExpiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS) },
    });
  }

  /** Marks the contact email verified if `tokenHash` is the live link; single-use. Returns whether it matched. */
  async verifyEmail(id: string, tokenHash: string): Promise<boolean> {
    const { count } = await this.prisma.organization.updateMany({
      where: { id, emailVerificationTokenHash: tokenHash, emailVerificationExpiresAt: { gt: new Date() } },
      data: { emailVerifiedAt: new Date(), emailVerificationTokenHash: null, emailVerificationExpiresAt: null },
    });
    return count === 1;
  }

  /** Whether `tokenHash` is the unexpired onboarding setup token issued for this organization. */
  async matchesOnboardingToken(id: string, tokenHash: string): Promise<boolean> {
    const record = await this.prisma.organization.findFirst({
      where: { id, onboardingTokenHash: tokenHash, onboardingTokenExpiresAt: { gt: new Date() } },
      select: { id: true },
    });
    return record !== null;
  }

  /**
   * Records a single-use resume link (`tokenHash` is the hash of the token about to be emailed), unless the organization
   * is unknown or complete ("unavailable"), a link was issued less than RESUME_LINK_MIN_INTERVAL_MS ago ("too_soon"),
   * or RESUME_LINK_MAX_OUTSTANDING links are already live ("too_many"). A new link never invalidates an older one, so a
   * third party who knows the identifier and email can't cancel the owner's link by asking for more.
   *
   * Atomicity: the organization row is locked first and the checks run after it (see lockIncompleteOrganization). Under
   * READ COMMITTED each statement sees what had committed when it started, so two concurrent requests could otherwise
   * both pass the interval and the cap; with the lock the second waits, then reads the first one's committed row.
   * Every time here is `now` (the application clock), never the database's.
   */
  async issueResumeLink(input: { organizationId: string; tokenHash: string; now?: Date }): Promise<ResumeLinkIssue> {
    const { organizationId, tokenHash, now = new Date() } = input;
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockIncompleteOrganization(tx, organizationId))) return "unavailable";

      const latest = await tx.onboardingResumeLink.findFirst({
        where: { organizationId },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      });
      if (latest && now.getTime() - latest.createdAt.getTime() < RESUME_LINK_MIN_INTERVAL_MS) return "too_soon";

      const outstanding = await tx.onboardingResumeLink.count({
        where: { organizationId, consumedAt: null, expiresAt: { gt: now } },
      });
      if (outstanding >= RESUME_LINK_MAX_OUTSTANDING) return "too_many";

      await tx.onboardingResumeLink.create({
        data: { organizationId, tokenHash, createdAt: now, expiresAt: new Date(now.getTime() + RESUME_LINK_TTL_MS) },
      });
      return "issued";
    });
  }

  /** Removes a link whose email could not be sent, so that failed attempt doesn't count against the interval or the cap. */
  async discardResumeLink(tokenHash: string): Promise<void> {
    await this.prisma.onboardingResumeLink.deleteMany({ where: { tokenHash, consumedAt: null } });
  }

  /**
   * Spends the emailed link `tokenHash` for `organizationId` and replaces the organization's setup token with
   * `setupTokenHash`, so every earlier setup token — a squatter's included — stops working and only the browser that
   * followed the link continues. Opening a link that only the mailbox could read proves control of it, so an unverified
   * email becomes verified (an existing verification time is never overwritten), and every other outstanding link is
   * spent too: one redeem revokes the rest. The organization's in-flight onboarding OAuth states are deleted as well, so a
   * displaced holder cannot finish a Salesforce handshake it started before the rotation; staff-login states are left
   * alone. Returns false, changing nothing, for an unknown, spent, expired or foreign
   * link, and for an organization that is unknown or already complete.
   *
   * Atomicity: it takes the same organization row lock as issueResumeLink before anything else, so a redeem and an issue
   * (or two redeems) for one organization run one after the other, in one lock order, and can't deadlock. The single
   * conditional UPDATE of the link (`consumedAt: null`) is what makes it single-use. Any error rolls the whole
   * transaction back, leaving the link unspent and the OAuth states in place.
   */
  async redeemResumeLink(input: { organizationId: string; tokenHash: string; setupTokenHash: string; now?: Date }): Promise<boolean> {
    const { organizationId, tokenHash, setupTokenHash, now = new Date() } = input;
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockIncompleteOrganization(tx, organizationId))) return false;

      const spent = await tx.onboardingResumeLink.updateMany({
        where: { organizationId, tokenHash, consumedAt: null, expiresAt: { gt: now } },
        data: { consumedAt: now },
      });
      if (spent.count !== 1) return false;

      await tx.organization.update({
        where: { id: organizationId },
        data: { onboardingTokenHash: setupTokenHash, onboardingTokenExpiresAt: new Date(now.getTime() + ONBOARDING_TOKEN_TTL_MS) },
      });
      await tx.organization.updateMany({
        where: { id: organizationId, emailVerifiedAt: null },
        data: { emailVerifiedAt: now, emailVerificationTokenHash: null, emailVerificationExpiresAt: null },
      });
      await tx.onboardingResumeLink.updateMany({
        where: { organizationId, consumedAt: null, expiresAt: { gt: now } },
        data: { consumedAt: now },
      });
      await tx.staffOAuthState.deleteMany({ where: { organizationId, purpose: "onboarding" } });
      return true;
    });
  }

  /**
   * Consumer Key/Secret pasted in the onboarding wizard — the secret is encrypted before it is
   * written. A different Consumer Key is a different Connected App, and a refresh token is only
   * valid for the app that issued it, so switching apps drops the stored token and returns the
   * tenant to "pending" until it re-authorizes. The bound sfOrgId is kept (see handleCallback).
   */
  async saveSalesforceCredentials(id: string, input: { consumerKey: string; consumerSecret: string; loginUrl?: string }): Promise<void> {
    const current = await this.prisma.organization.findUnique({ where: { id }, select: { sfConsumerKey: true } });
    const appChanged = current?.sfConsumerKey !== input.consumerKey;
    await this.prisma.organization.update({
      where: { id },
      data: {
        sfConsumerKey: input.consumerKey,
        sfConsumerSecretEnc: encryptSecret(input.consumerSecret, this.masterKeyHex),
        ...(input.loginUrl ? { sfLoginUrl: input.loginUrl } : {}),
        ...(appChanged ? { sfRefreshTokenEnc: null, ...CLEAR_SESSION, connectionStatus: "pending", connectionError: null } : {}),
      },
    });
  }

  /** Result of a successful OAuth connection handshake. */
  async saveConnectionResult(id: string, input: { refreshToken: string; instanceUrl: string; sfOrgId: string }): Promise<void> {
    await this.prisma.organization.update({
      where: { id },
      data: {
        sfRefreshTokenEnc: encryptSecret(input.refreshToken, this.masterKeyHex),
        ...CLEAR_SESSION,
        sfInstanceUrl: input.instanceUrl,
        sfOrgId: input.sfOrgId,
        connectionStatus: "connected",
        connectionError: null,
      },
    });
  }

  /**
   * Salesforce issued a new refresh token during a refresh (rotation policy) — the old one is now
   * dead. Compare-and-swap: written only while `previousRefreshToken` is still the stored one, so a
   * slower instance can't overwrite a newer rotation. Returns whether it was written.
   */
  async saveRotatedRefreshToken(id: string, previousRefreshToken: string, refreshToken: string): Promise<boolean> {
    const storedCipher = await this.storedRefreshTokenCipherIf(id, previousRefreshToken);
    if (!storedCipher) return false;
    const { count } = await this.prisma.organization.updateMany({
      where: { id, sfRefreshTokenEnc: storedCipher },
      data: { sfRefreshTokenEnc: encryptSecret(refreshToken, this.masterKeyHex) },
    });
    return count === 1;
  }

  /**
   * Salesforce rejected `rejectedRefreshToken` — marks the org as needing a reconnect, unless the
   * stored token has since moved on (another instance rotated it), in which case the org is fine.
   * Returns whether the org was marked.
   */
  async recordRefreshTokenRejected(id: string, rejectedRefreshToken: string, message: string): Promise<boolean> {
    const storedCipher = await this.storedRefreshTokenCipherIf(id, rejectedRefreshToken);
    if (!storedCipher) return false;
    const { count } = await this.prisma.organization.updateMany({
      where: { id, sfRefreshTokenEnc: storedCipher },
      data: { ...CLEAR_SESSION, connectionStatus: "error", connectionError: message },
    });
    return count === 1;
  }

  /** The shared access-token session while it is still valid, else null. */
  async loadSalesforceSession(id: string): Promise<SalesforceSession | null> {
    const record = await this.prisma.organization.findUnique({
      where: { id },
      select: { connectionStatus: true, sfSessionEnc: true, sfSessionExpiresAt: true },
    });
    if (record?.connectionStatus !== "connected" || !record.sfSessionEnc || !record.sfSessionExpiresAt) return null;
    if (record.sfSessionExpiresAt.getTime() <= Date.now()) return null;
    const session = this.parseSession(id, record.sfSessionEnc);
    return session ? { ...session, expiresAt: record.sfSessionExpiresAt } : null;
  }

  /**
   * The stored session is only a cache of what a refresh can mint again, so an unreadable one (sealed under a
   * previous ENCRYPTION_KEY, truncated, or an older shape) must read as "no session" — not throw, which would fail
   * every request for the tenant before the refresh path that would replace it is ever reached.
   */
  private parseSession(id: string, cipher: string): Omit<SalesforceSession, "expiresAt"> | null {
    try {
      const parsed: unknown = JSON.parse(decryptSecret(cipher, this.masterKeyHex));
      const session = parsed as Partial<Omit<SalesforceSession, "expiresAt">> | null;
      if (
        typeof session?.accessToken === "string" &&
        typeof session.instanceUrl === "string" &&
        typeof session.salesforceOrgId === "string" &&
        typeof session.integrationUserId === "string"
      ) {
        return { accessToken: session.accessToken, instanceUrl: session.instanceUrl, salesforceOrgId: session.salesforceOrgId, integrationUserId: session.integrationUserId };
      }
    } catch {
      // Fall through: same outcome as a malformed shape.
    }
    console.warn(JSON.stringify({ event: "salesforce_session_unreadable", organizationId: id }));
    return null;
  }

  /** Publishes a freshly minted session for every instance — only while the tenant is still connected. */
  async saveSalesforceSession(id: string, session: SalesforceSession): Promise<void> {
    const { expiresAt, ...secret } = session;
    await this.prisma.organization.updateMany({
      where: { id, connectionStatus: "connected" },
      data: { sfSessionEnc: encryptSecret(JSON.stringify(secret), this.masterKeyHex), sfSessionExpiresAt: expiresAt },
    });
  }

  /** The stored refresh-token ciphertext when it decrypts to `refreshToken` (AES-GCM ciphertexts differ per encryption, so compare plaintexts). */
  private async storedRefreshTokenCipherIf(id: string, refreshToken: string): Promise<string | null> {
    const record = await this.prisma.organization.findUnique({ where: { id }, select: { sfRefreshTokenEnc: true } });
    const cipher = record?.sfRefreshTokenEnc;
    if (!cipher) return null;
    return decryptSecret(cipher, this.masterKeyHex) === refreshToken ? cipher : null;
  }

  /** Null until the onboarding wizard has stored both halves of the Connected App credentials. */
  async loadConnectedAppCredentials(id: string): Promise<ConnectedAppCredentials | null> {
    const record = await this.prisma.organization.findUnique({ where: { id } });
    if (!record?.sfConsumerKey || !record.sfConsumerSecretEnc) return null;
    return {
      clientId: record.sfConsumerKey,
      clientSecret: decryptSecret(record.sfConsumerSecretEnc, this.masterKeyHex),
      loginUrl: record.sfLoginUrl,
    };
  }

  /** Null unless the tenant is currently connected — a tenant in "error" must reconnect, not keep retrying a rejected token. */
  async loadConnectionCredentials(id: string): Promise<ConnectionCredentials | null> {
    const record = await this.prisma.organization.findUnique({ where: { id } });
    if (
      !record ||
      record.connectionStatus !== "connected" ||
      !record.sfConsumerKey ||
      !record.sfConsumerSecretEnc ||
      !record.sfRefreshTokenEnc
    ) {
      return null;
    }
    return {
      clientId: record.sfConsumerKey,
      clientSecret: decryptSecret(record.sfConsumerSecretEnc, this.masterKeyHex),
      loginUrl: record.sfLoginUrl,
      refreshToken: decryptSecret(record.sfRefreshTokenEnc, this.masterKeyHex),
    };
  }

  /** The OAuth handshake failed, or Salesforce later rejected the stored refresh token — the org is not connected. */
  async recordConnectionError(id: string, message: string): Promise<void> {
    await this.prisma.organization.update({
      where: { id },
      data: { ...CLEAR_SESSION, connectionStatus: "error", connectionError: message },
    });
  }

  /** The org connected fine, but the post-connect metadata deploy failed — connectionStatus stays "connected". */
  async recordMetadataDeployError(id: string, message: string): Promise<void> {
    await this.prisma.organization.update({ where: { id }, data: { connectionError: message } });
  }

  async markMetadataDeployed(id: string): Promise<void> {
    await this.prisma.organization.update({
      where: { id },
      data: { metadataDeployedAt: new Date(), connectionError: null },
    });
  }
}

async function revokeStaffSessions(tx: Prisma.TransactionClient, organizationId: string): Promise<void> {
  const staff = await tx.staffUser.findMany({ where: { organizationId }, select: { id: true } });
  await tx.staffRefreshToken.updateMany({
    where: { staffUserId: { in: staff.map((s) => s.id) }, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/**
 * First statement of every resume-link issue and redeem: row-locks the organization, and finds it only while its setup
 * is incomplete (Postgres re-checks the predicate after waiting for a lock, so an organization that completes in the
 * meantime reads as gone). Taking it first, in every method, serialises them per organization with one lock order.
 */
async function lockIncompleteOrganization(tx: Prisma.TransactionClient, organizationId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} AND "metadataDeployedAt" IS NULL FOR UPDATE`;
  return rows.length === 1;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

function toRecord(record: Organization): OrganizationRecord {
  return {
    id: record.id,
    name: record.name,
    slug: record.slug,
    sfConsumerKey: record.sfConsumerKey,
    hasConsumerSecret: record.sfConsumerSecretEnc !== null,
    hasRefreshToken: record.sfRefreshTokenEnc !== null,
    sfInstanceUrl: record.sfInstanceUrl,
    sfLoginUrl: record.sfLoginUrl,
    sfOrgId: record.sfOrgId,
    connectionStatus: record.connectionStatus as OrganizationConnectionStatus,
    connectionError: record.connectionError,
    metadataDeployedAt: record.metadataDeployedAt,
    encryptionKeyVersion: record.encryptionKeyVersion,
    emailVerified: record.emailVerifiedAt !== null,
    createdAt: record.createdAt,
  };
}
