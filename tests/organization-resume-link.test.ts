import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PrismaClient } from "@prisma/client";
import {
  ONBOARDING_TOKEN_TTL_MS,
  OrganizationRepository,
  RESUME_LINK_MAX_OUTSTANDING,
  RESUME_LINK_MIN_INTERVAL_MS,
  RESUME_LINK_TTL_MS,
} from "../integrations/postgres/src/repositories/organization.repository";

// These tests drive OrganizationRepository against an in-memory double of the Prisma client that runs one statement
// after another. They show WHICH statements the repository issues, in what order, and what it decides from the rows it
// reads. They cannot show atomicity: that the organization row lock (SELECT ... FOR UPDATE) serialises two concurrent
// issues or redeems, and that a failed transaction rolls back, are Postgres properties. The double only emulates a
// rollback so that an error swallowed inside a transaction would be visible.

type Where = Record<string, unknown>;

interface OrganizationRow {
  id: string;
  slug: string;
  contactEmail: string | null;
  metadataDeployedAt: Date | null;
  emailVerifiedAt: Date | null;
  emailVerificationTokenHash: string | null;
  emailVerificationExpiresAt: Date | null;
  onboardingTokenHash: string | null;
  onboardingTokenExpiresAt: Date | null;
}

interface OAuthStateRow {
  state: string;
  organizationId: string;
  purpose: string;
}

interface LinkRow {
  id: string;
  organizationId: string;
  tokenHash: string;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}

/** Plain equality, null, and `{ gt: Date }` — the only filters the repository uses. Anything else fails loudly. */
function matches(row: object, where: Where): boolean {
  return Object.entries(where).every(([field, expected]) => {
    const actual = (row as Record<string, unknown>)[field];
    if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime();
    if (expected !== null && typeof expected === "object") {
      assert.deepEqual(Object.keys(expected), ["gt"], `the double supports only { gt } on ${field}`);
      return actual instanceof Date && actual.getTime() > (expected as { gt: Date }).gt.getTime();
    }
    return actual === expected;
  });
}

function project<T extends object>(row: T, select?: Record<string, boolean>): T | Partial<T> {
  if (!select) return row;
  const picked = Object.entries(select).filter(([, on]) => on).map(([field]) => [field, (row as Record<string, unknown>)[field]]);
  return Object.fromEntries(picked) as Partial<T>;
}

type ClientName = "pool" | "tx";

function fakeDatabase(seed: { organizations: OrganizationRow[]; links?: LinkRow[]; oauthStates?: OAuthStateRow[] }) {
  const organizations = seed.organizations;
  const links = seed.links ?? [];
  const oauthStates = seed.oauthStates ?? [];
  const calls: { client: ClientName; op: string; args: unknown }[] = [];
  let inTransaction = false;
  let created = 0;

  /**
   * The client the repository sees. Inside $transaction the pool client must not be used: a statement that escaped the
   * transaction would not hold its row lock or roll back with it, so any pool-client call made meanwhile throws.
   */
  const clientFor = (client: ClientName) => {
    const record = (op: string, args: unknown): void => {
      if (client === "pool" && inTransaction) throw new Error(`${op} ran on the pool client inside a transaction`);
      calls.push({ client, op, args });
    };
    return {
      organization: {
        findFirst: async (args: { where: Where; select?: Record<string, boolean> }) => {
          record("organization.findFirst", args);
          const row = organizations.find((candidate) => matches(candidate, args.where));
          return row ? project(row, args.select) : null;
        },
        update: async (args: { where: Where; data: Partial<OrganizationRow> }) => {
          record("organization.update", args);
          const row = organizations.find((candidate) => matches(candidate, args.where));
          if (!row) throw new Error("Record to update not found.");
          return Object.assign(row, args.data);
        },
        updateMany: async (args: { where: Where; data: Partial<OrganizationRow> }) => {
          record("organization.updateMany", args);
          const rows = organizations.filter((candidate) => matches(candidate, args.where));
          for (const row of rows) Object.assign(row, args.data);
          return { count: rows.length };
        },
      },
      onboardingResumeLink: {
        findFirst: async (args: { where: Where; orderBy: { createdAt: "desc" }; select?: Record<string, boolean> }) => {
          record("link.findFirst", args);
          const [latest] = links.filter((candidate) => matches(candidate, args.where)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
          return latest ? project(latest, args.select) : null;
        },
        count: async (args: { where: Where }) => {
          record("link.count", args);
          return links.filter((candidate) => matches(candidate, args.where)).length;
        },
        create: async (args: { data: Omit<LinkRow, "id" | "consumedAt"> }) => {
          record("link.create", args);
          const row: LinkRow = { id: `link-${++created}`, consumedAt: null, ...args.data };
          links.push(row);
          return row;
        },
        updateMany: async (args: { where: Where; data: Partial<LinkRow> }) => {
          record("link.updateMany", args);
          const rows = links.filter((candidate) => matches(candidate, args.where));
          for (const row of rows) Object.assign(row, args.data);
          return { count: rows.length };
        },
        deleteMany: async (args: { where: Where }) => {
          record("link.deleteMany", args);
          const doomed = links.filter((candidate) => matches(candidate, args.where));
          for (const row of doomed) links.splice(links.indexOf(row), 1);
          return { count: doomed.length };
        },
      },
      staffOAuthState: {
        deleteMany: async (args: { where: Where }) => {
          record("oauthState.deleteMany", args);
          const doomed = oauthStates.filter((candidate) => matches(candidate, args.where));
          for (const row of doomed) oauthStates.splice(oauthStates.indexOf(row), 1);
          return { count: doomed.length };
        },
      },
      /** The row lock: finds the organization only while it is incomplete, like the real statement. */
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        record("lock", { sql: strings.join("?").replace(/\s+/g, " ").trim(), values });
        return organizations.filter((row) => row.id === values[0] && row.metadataDeployedAt === null).map((row) => ({ id: row.id }));
      },
    };
  };

  const pool = clientFor("pool");
  /** What $transaction hands to its callback: a different object from the pool client. */
  const delegates = clientFor("tx");
  const prisma = {
    ...pool,
    $transaction: async <T>(work: (tx: typeof delegates) => Promise<T>): Promise<T> => {
      const snapshot = structuredClone({ organizations, links, oauthStates });
      inTransaction = true;
      try {
        return await work(delegates);
      } catch (err) {
        organizations.splice(0, organizations.length, ...snapshot.organizations);
        links.splice(0, links.length, ...snapshot.links);
        oauthStates.splice(0, oauthStates.length, ...snapshot.oauthStates);
        throw err;
      } finally {
        inTransaction = false;
      }
    },
  };
  /** Every statement of the calls so far went through the transaction client. */
  const allInTransaction = (): boolean => calls.length > 0 && calls.every((call) => call.client === "tx");
  return { prisma, delegates, organizations, links, oauthStates, calls, allInTransaction, ops: () => calls.map((call) => call.op) };
}

type Database = ReturnType<typeof fakeDatabase>;

const NOW = new Date("2026-12-23T10:00:00.000Z");
const before = (ms: number) => new Date(NOW.getTime() - ms);
const after = (ms: number) => new Date(NOW.getTime() + ms);
const minutes = (count: number) => count * 60_000;

function organization(overrides: Partial<OrganizationRow> = {}): OrganizationRow {
  return {
    id: "org-1",
    slug: "acme",
    contactEmail: "jane.doe@example.com",
    metadataDeployedAt: null,
    emailVerifiedAt: null,
    emailVerificationTokenHash: "verification-hash",
    emailVerificationExpiresAt: after(minutes(30)),
    onboardingTokenHash: "old-setup-hash",
    onboardingTokenExpiresAt: after(minutes(30)),
    ...overrides,
  };
}

let linkCount = 0;
/** A live link issued well outside the minimum interval, unless overridden. */
function link(overrides: Partial<LinkRow> = {}): LinkRow {
  linkCount += 1;
  return {
    id: `seed-${linkCount}`,
    organizationId: "org-1",
    tokenHash: `seed-hash-${linkCount}`,
    expiresAt: after(RESUME_LINK_TTL_MS),
    consumedAt: null,
    createdAt: before(RESUME_LINK_MIN_INTERVAL_MS * 3),
    ...overrides,
  };
}

const repositoryOver = (db: Database) => new OrganizationRepository(db.prisma as unknown as PrismaClient, "ab".repeat(32));
const issue = (db: Database, tokenHash = "new-hash", organizationId = "org-1") =>
  repositoryOver(db).issueResumeLink({ organizationId, tokenHash, now: NOW });
const redeem = (db: Database, tokenHash: string, organizationId = "org-1") =>
  repositoryOver(db).redeemResumeLink({ organizationId, tokenHash, setupTokenHash: "new-setup-hash", now: NOW });

describe("issuing a resume link", () => {
  test("locks the organization row before any other statement, binding the id as a parameter", async () => {
    const db = fakeDatabase({ organizations: [organization()] });
    await issue(db);

    assert.equal(db.ops()[0], "lock");
    assert.deepEqual(db.calls[0]?.args, {
      sql: 'SELECT "id" FROM "Organization" WHERE "id" = ? AND "metadataDeployedAt" IS NULL FOR UPDATE',
      values: ["org-1"],
    });
    assert.ok(db.allInTransaction(), "the lock and every statement after it went through the transaction client");
  });

  test("is unavailable, and writes nothing, when the lock finds no incomplete organization", async () => {
    const unknown = fakeDatabase({ organizations: [] });
    const complete = fakeDatabase({ organizations: [organization({ metadataDeployedAt: before(minutes(5)) })] });

    for (const db of [unknown, complete]) {
      assert.equal(await issue(db), "unavailable");
      assert.deepEqual(db.ops(), ["lock"]);
      assert.equal(db.links.length, 0);
    }
  });

  test("refuses a link just inside the minimum interval and issues one at exactly the interval", async () => {
    const justInside = fakeDatabase({ organizations: [organization()], links: [link({ createdAt: before(RESUME_LINK_MIN_INTERVAL_MS - 1) })] });
    assert.equal(await issue(justInside), "too_soon");
    assert.equal(justInside.links.length, 1, "a refused request writes nothing");

    const atInterval = fakeDatabase({ organizations: [organization()], links: [link({ createdAt: before(RESUME_LINK_MIN_INTERVAL_MS) })] });
    assert.equal(await issue(atInterval), "issued");
    assert.equal(atInterval.links.length, 2);
  });

  test("measures the interval from the newest link, spent or not", async () => {
    const db = fakeDatabase({
      organizations: [organization()],
      links: [link({ createdAt: before(minutes(30)) }), link({ createdAt: before(RESUME_LINK_MIN_INTERVAL_MS - 1), consumedAt: before(1) })],
    });
    assert.equal(await issue(db), "too_soon");
  });

  test("refuses a link while the cap of live links is reached", async () => {
    const lives = Array.from({ length: RESUME_LINK_MAX_OUTSTANDING }, (_, index) => link({ createdAt: before(minutes(3 * (index + 1))) }));
    const db = fakeDatabase({ organizations: [organization()], links: lives });

    assert.equal(await issue(db), "too_many");
    assert.equal(db.links.length, RESUME_LINK_MAX_OUTSTANDING, "a refused request writes nothing");
  });

  test("counts only live links toward the cap: spent and expired ones do not (1 live + 2 spent would reach it if they did)", async () => {
    const db = fakeDatabase({
      organizations: [organization()],
      links: [
        link({ createdAt: before(minutes(3)) }),
        link({ createdAt: before(minutes(6)), consumedAt: before(minutes(5)) }),
        link({ createdAt: before(minutes(8)), consumedAt: before(minutes(7)) }),
        link({ createdAt: before(minutes(90)), expiresAt: before(minutes(30)) }),
        link({ createdAt: before(minutes(59)), expiresAt: NOW }),
      ],
    });
    assert.equal(await issue(db), "issued");
  });

  test("keeps another organization's links out of its interval and its cap", async () => {
    const others = [0.5, 3, 6, 9].map((count) => link({ organizationId: "org-2", createdAt: before(minutes(count)) }));
    const db = fakeDatabase({ organizations: [organization(), organization({ id: "org-2", slug: "other" })], links: others });

    assert.equal(await issue(db), "issued");
  });

  test("stores the hash with createdAt = now and expiresAt = now + TTL, and never invalidates an earlier link", async () => {
    const earlier = link({ createdAt: before(minutes(10)) });
    const db = fakeDatabase({ organizations: [organization()], links: [earlier] });

    assert.equal(await issue(db, "the-token-hash"), "issued");

    const stored = db.links.find((row) => row.tokenHash === "the-token-hash");
    assert.deepEqual(stored, {
      id: stored?.id,
      organizationId: "org-1",
      tokenHash: "the-token-hash",
      createdAt: NOW,
      expiresAt: after(RESUME_LINK_TTL_MS),
      consumedAt: null,
    });
    assert.equal(earlier.consumedAt, null);
    assert.deepEqual(db.ops(), ["lock", "link.findFirst", "link.count", "link.create"]);
    assert.ok(db.allInTransaction());
  });

  test("takes the current time when none is given", async () => {
    const db = fakeDatabase({ organizations: [organization()] });
    await repositoryOver(db).issueResumeLink({ organizationId: "org-1", tokenHash: "h" });

    const [stored] = db.links;
    assert.ok(stored);
    assert.ok(Math.abs(stored.createdAt.getTime() - Date.now()) < minutes(5), "createdAt is the application clock");
    assert.equal(stored.expiresAt.getTime() - stored.createdAt.getTime(), RESUME_LINK_TTL_MS);
  });
});

describe("discarding a resume link", () => {
  test("deletes only the unspent row with that hash", async () => {
    const wanted = link({ tokenHash: "wanted" });
    const spent = link({ tokenHash: "spent", consumedAt: before(minutes(1)) });
    const other = link({ tokenHash: "other" });
    const db = fakeDatabase({ organizations: [organization()], links: [wanted, spent, other] });

    await repositoryOver(db).discardResumeLink("wanted");
    await repositoryOver(db).discardResumeLink("spent");

    assert.deepEqual(db.links.map((row) => row.tokenHash), ["spent", "other"]);
    assert.ok(db.calls.every((call) => call.client === "pool"), "a lone delete needs no transaction");
    assert.deepEqual(db.calls.map((call) => call.args), [{ where: { tokenHash: "wanted", consumedAt: null } }, { where: { tokenHash: "spent", consumedAt: null } }]);
  });
});

describe("redeeming a resume link", () => {
  test("locks the organization row before any other statement", async () => {
    const db = fakeDatabase({ organizations: [organization()], links: [link({ tokenHash: "h" })] });
    await redeem(db, "h");

    assert.equal(db.ops()[0], "lock");
    assert.deepEqual(db.calls[0]?.args, {
      sql: 'SELECT "id" FROM "Organization" WHERE "id" = ? AND "metadataDeployedAt" IS NULL FOR UPDATE',
      values: ["org-1"],
    });
    assert.ok(db.allInTransaction(), "the lock and every statement after it went through the transaction client");
  });

  test("returns false, touching nothing, when the lock finds no incomplete organization", async () => {
    const unknown = fakeDatabase({ organizations: [], links: [link({ tokenHash: "h" })] });
    const complete = fakeDatabase({ organizations: [organization({ metadataDeployedAt: before(minutes(5)) })], links: [link({ tokenHash: "h" })] });

    for (const db of [unknown, complete]) {
      assert.equal(await redeem(db, "h"), false);
      assert.deepEqual(db.ops(), ["lock"]);
      assert.equal(db.links[0]?.consumedAt, null);
    }
  });

  test("returns false and leaves the organization alone when no link can be spent", async () => {
    const onboardingState = (): OAuthStateRow => ({ state: "in-flight", organizationId: "org-1", purpose: "onboarding" });
    const cases: Record<string, LinkRow[]> = {
      "an unknown hash": [link({ tokenHash: "something-else" })],
      "a spent link": [link({ tokenHash: "h", consumedAt: before(minutes(1)) })],
      "a link that expires exactly now": [link({ tokenHash: "h", expiresAt: NOW })],
      "another organization's link": [link({ tokenHash: "h", organizationId: "org-2" })],
    };
    for (const [name, links] of Object.entries(cases)) {
      const db = fakeDatabase({ organizations: [organization(), organization({ id: "org-2", slug: "other" })], links, oauthStates: [onboardingState()] });

      assert.equal(await redeem(db, "h"), false, name);
      assert.deepEqual(db.ops(), ["lock", "link.updateMany"], name);
      assert.deepEqual(db.oauthStates, [onboardingState()], `${name}: an in-flight handshake survives a refused link`);
      assert.equal(db.organizations[0]?.onboardingTokenHash, "old-setup-hash", name);
      assert.equal(db.organizations[0]?.emailVerifiedAt, null, name);
    }
  });

  test("spends the link, rotates the setup token and verifies an unverified email", async () => {
    const db = fakeDatabase({ organizations: [organization()], links: [link({ tokenHash: "h", expiresAt: after(1) })] });

    assert.equal(await redeem(db, "h"), true);

    assert.equal(db.links[0]?.consumedAt?.getTime(), NOW.getTime());
    assert.deepEqual(db.organizations[0], organization({
      onboardingTokenHash: "new-setup-hash",
      onboardingTokenExpiresAt: after(ONBOARDING_TOKEN_TTL_MS),
      emailVerifiedAt: NOW,
      emailVerificationTokenHash: null,
      emailVerificationExpiresAt: null,
    }));
    assert.deepEqual(db.ops(), [
      "lock",
      "link.updateMany",
      "organization.update",
      "organization.updateMany",
      "link.updateMany",
      "oauthState.deleteMany",
    ]);
    assert.ok(db.allInTransaction(), "no statement ran outside the transaction");
  });

  test("deletes the organization's in-flight onboarding OAuth states, and only those", async () => {
    const db = fakeDatabase({
      organizations: [organization(), organization({ id: "org-2", slug: "other" })],
      links: [link({ tokenHash: "h" })],
      oauthStates: [
        { state: "mine-onboarding-1", organizationId: "org-1", purpose: "onboarding" },
        { state: "mine-onboarding-2", organizationId: "org-1", purpose: "onboarding" },
        { state: "mine-login", organizationId: "org-1", purpose: "staff_login" },
        { state: "theirs-onboarding", organizationId: "org-2", purpose: "onboarding" },
      ],
    });

    assert.equal(await redeem(db, "h"), true);

    assert.deepEqual(db.oauthStates.map((row) => row.state), ["mine-login", "theirs-onboarding"]);
    const deletion = db.calls.find((call) => call.op === "oauthState.deleteMany");
    assert.deepEqual(deletion?.args, { where: { organizationId: "org-1", purpose: "onboarding" } });
  });

  test("still rotates the setup token, but never overwrites an existing verification time", async () => {
    const verifiedAt = before(minutes(60 * 24));
    const db = fakeDatabase({
      organizations: [organization({ emailVerifiedAt: verifiedAt, emailVerificationTokenHash: null, emailVerificationExpiresAt: null })],
      links: [link({ tokenHash: "h" })],
    });

    assert.equal(await redeem(db, "h"), true);

    assert.equal(db.organizations[0]?.emailVerifiedAt, verifiedAt);
    assert.equal(db.organizations[0]?.onboardingTokenHash, "new-setup-hash");
  });

  test("spends every other live link of the organization, and only those", async () => {
    const redeemed = link({ tokenHash: "h" });
    const otherLive = link({ tokenHash: "live" });
    const expired = link({ tokenHash: "expired", createdAt: before(minutes(90)), expiresAt: before(minutes(30)) });
    const foreign = link({ tokenHash: "foreign", organizationId: "org-2" });
    const db = fakeDatabase({ organizations: [organization(), organization({ id: "org-2", slug: "other" })], links: [redeemed, otherLive, expired, foreign] });

    assert.equal(await redeem(db, "h"), true);

    const consumed = Object.fromEntries(db.links.map((row) => [row.tokenHash, row.consumedAt?.getTime() ?? null]));
    assert.deepEqual(consumed, { h: NOW.getTime(), live: NOW.getTime(), expired: null, foreign: null });
  });

  test("a link works once", async () => {
    const db = fakeDatabase({ organizations: [organization()], links: [link({ tokenHash: "h" })] });

    assert.equal(await redeem(db, "h"), true);
    assert.equal(await redeem(db, "h"), false);
  });

  test("an error part-way through is not swallowed, so the transaction rolls back and the link stays unspent", async () => {
    const db = fakeDatabase({ organizations: [organization()], links: [link({ tokenHash: "h" })] });
    db.delegates.organization.update = async () => {
      throw new Error("connection lost");
    };

    await assert.rejects(redeem(db, "h"), /connection lost/);

    assert.equal(db.links[0]?.consumedAt, null);
    assert.equal(db.organizations[0]?.onboardingTokenHash, "old-setup-hash");
  });

  test("a failure while deleting the OAuth states rolls back the redeem: link unspent, token and states unchanged", async () => {
    const state: OAuthStateRow = { state: "in-flight", organizationId: "org-1", purpose: "onboarding" };
    const db = fakeDatabase({ organizations: [organization()], links: [link({ tokenHash: "h" })], oauthStates: [state] });
    db.delegates.staffOAuthState.deleteMany = async () => {
      throw new Error("connection lost");
    };

    await assert.rejects(redeem(db, "h"), /connection lost/);

    assert.equal(db.links[0]?.consumedAt, null);
    assert.equal(db.organizations[0]?.onboardingTokenHash, "old-setup-hash");
    assert.deepEqual(db.oauthStates, [state]);
  });
});

describe("finding an incomplete organization by slug", () => {
  test("filters on the lower-cased slug and on an unfinished setup, and returns only what the caller needs", async () => {
    const db = fakeDatabase({ organizations: [organization({ slug: "acme" })] });

    assert.deepEqual(await repositoryOver(db).findIncompleteBySlug("ACME"), { id: "org-1", slug: "acme", contactEmail: "jane.doe@example.com" });
    assert.deepEqual(db.calls[0]?.args, {
      where: { slug: "acme", metadataDeployedAt: null },
      select: { id: true, slug: true, contactEmail: true },
    });
  });

  test("is null for an unknown identifier and for a finished organization", async () => {
    const db = fakeDatabase({ organizations: [organization({ slug: "done", metadataDeployedAt: before(minutes(5)) })] });

    assert.equal(await repositoryOver(db).findIncompleteBySlug("done"), null);
    assert.equal(await repositoryOver(db).findIncompleteBySlug("nobody"), null);
  });
});
