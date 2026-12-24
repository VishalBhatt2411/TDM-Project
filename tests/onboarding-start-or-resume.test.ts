import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { runInThisContext } from "node:vm";
import ts from "typescript";

interface Input {
  name: string;
  slug: string;
  adminEmail: string;
}
type Outcome = { outcome: "created" | "continued_here"; organization: string } | { outcome: "resume_link_sent" };
interface Deps {
  heldSetup(slug: string): { organizationId: string; token: string } | undefined;
  readStatus(organizationId: string): Promise<string>;
  forget(slug: string, organizationId: string, sentToken: string): void;
  create(input: Input): Promise<string>;
  requestLink(input: { slug: string; adminEmail: string }): Promise<void>;
  statusOf(error: unknown): number | undefined;
}
interface Module {
  startOrResume(input: Input, deps: Deps): Promise<Outcome>;
}

const MODULE_FILE = path.join(__dirname, "..", "apps", "web", "src", "lib", "start-or-resume.ts");

/** The web package is an ES-module package, so the import-free module is compiled to CommonJS and run here. */
function load(): Module {
  const { outputText } = ts.transpileModule(readFileSync(MODULE_FILE, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exported = {} as Module;
  runInThisContext(`(function (exports) {${outputText}\n})`, { filename: MODULE_FILE })(exported);
  return exported;
}

const { startOrResume } = load();

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

const INPUT: Input = { name: "Acme", slug: "acme", adminEmail: "admin@acme.test" };

/** Hand-written doubles that record calls; each behaviour is replaced per test. */
function setup(overrides: Partial<Deps> = {}) {
  const calls: string[] = [];
  const deps: Deps = {
    heldSetup: () => {
      calls.push("heldSetup");
      return { organizationId: "org-1", token: "token-1" };
    },
    readStatus: async () => {
      calls.push("readStatus");
      return "status";
    },
    forget: (slug, organizationId, sentToken) => {
      calls.push(`forget:${slug}:${organizationId}:${sentToken}`);
    },
    create: async () => {
      calls.push("create");
      return "new-org";
    },
    requestLink: async () => {
      calls.push("requestLink");
    },
    statusOf: (error) => (error instanceof HttpError ? error.status : undefined),
    ...overrides,
  };
  return { deps, calls };
}

const failWith = (error: Error, calls: string[], name: string) => async () => {
  calls.push(name);
  throw error;
};

describe("startOrResume", () => {
  test("a held key the API accepts continues here without creating or emailing", async () => {
    const { deps, calls } = setup();
    assert.deepEqual(await startOrResume(INPUT, deps), { outcome: "continued_here", organization: "status" });
    assert.deepEqual(calls, ["heldSetup", "readStatus"]);
  });

  test("a rejected key (404) is dropped with its hint, then the company is created", async () => {
    const calls: string[] = [];
    const { deps } = setup({
      readStatus: failWith(new HttpError(404), calls, "readStatus"),
      forget: (slug, organizationId, sentToken) => void calls.push(`forget:${slug}:${organizationId}:${sentToken}`),
      create: async () => (calls.push("create"), "new-org"),
    });
    assert.deepEqual(await startOrResume(INPUT, deps), { outcome: "created", organization: "new-org" });
    assert.deepEqual(calls, ["readStatus", "forget:acme:org-1:token-1", "create"]);
  });

  for (const failure of [new Error("network down"), new HttpError(500)]) {
    test(`a status failure that is not a 404 (${failure.message}) drops nothing and falls through`, async () => {
      const calls: string[] = [];
      const { deps } = setup({
        readStatus: failWith(failure, calls, "readStatus"),
        forget: () => calls.push("forget"),
        create: async () => (calls.push("create"), "new-org"),
      });
      assert.deepEqual(await startOrResume(INPUT, deps), { outcome: "created", organization: "new-org" });
      assert.deepEqual(calls, ["readStatus", "create"]);
    });
  }

  test("without a held setup there is no status call", async () => {
    const { deps, calls } = setup({ heldSetup: () => undefined });
    assert.deepEqual(await startOrResume(INPUT, deps), { outcome: "created", organization: "new-org" });
    assert.deepEqual(calls, ["create"]);
  });

  test("a conflict followed by a sent link reports the link", async () => {
    const calls: string[] = [];
    const { deps } = setup({
      heldSetup: () => undefined,
      create: failWith(new HttpError(409), calls, "create"),
      requestLink: async () => void calls.push("requestLink"),
    });
    assert.deepEqual(await startOrResume(INPUT, deps), { outcome: "resume_link_sent" });
    assert.deepEqual(calls, ["create", "requestLink"]);
  });

  test("a conflict with no matching unfinished setup rejects with the original conflict", async () => {
    const calls: string[] = [];
    const conflict = new HttpError(409);
    const { deps } = setup({
      heldSetup: () => undefined,
      create: failWith(conflict, calls, "create"),
      requestLink: failWith(new HttpError(404), calls, "requestLink"),
    });
    await assert.rejects(startOrResume(INPUT, deps), (error) => error === conflict);
  });

  for (const status of [429, 503]) {
    test(`a conflict followed by a ${status} from the link request rejects with that error`, async () => {
      const calls: string[] = [];
      const linkError = new HttpError(status);
      const { deps } = setup({
        heldSetup: () => undefined,
        create: failWith(new HttpError(409), calls, "create"),
        requestLink: failWith(linkError, calls, "requestLink"),
      });
      await assert.rejects(startOrResume(INPUT, deps), (error) => error === linkError);
    });
  }

  test("any other create failure is rethrown and no link is requested", async () => {
    const calls: string[] = [];
    const failure = new HttpError(500);
    const { deps } = setup({
      heldSetup: () => undefined,
      create: failWith(failure, calls, "create"),
      requestLink: async () => void calls.push("requestLink"),
    });
    await assert.rejects(startOrResume(INPUT, deps), (error) => error === failure);
    assert.deepEqual(calls, ["create"]);
  });
});
