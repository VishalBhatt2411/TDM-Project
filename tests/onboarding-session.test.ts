import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { runInThisContext } from "node:vm";
import ts from "typescript";

// The module's surface, spelled out so this project need not type-check the web source (it uses browser globals).
interface SessionStore {
  rememberOnboardingToken(organizationId: string, token: string): void;
  onboardingTokenFor(organizationId: string): string | undefined;
  forgetOnboardingToken(organizationId: string): void;
  forgetOnboardingTokenIf(organizationId: string, token: string): void;
  rememberOnboardingOrganization(slug: string, organizationId: string): void;
  onboardingOrganizationFor(slug: string): string | undefined;
  forgetOnboardingOrganization(slug: string): void;
}

const MODULE_FILE = path.join(__dirname, "..", "apps", "web", "src", "lib", "onboarding-session.ts");

/**
 * One browser tab's copy of the store: it has its own in-memory fallback and shares only localStorage with the other tabs.
 * apps/web is an ES-module package, which ts-node refuses to require(), so the file is compiled to CommonJS here and run
 * fresh each time. That only works while the module has no imports, which is also what keeps it loadable on its own.
 */
function openTab(): SessionStore {
  const { outputText } = ts.transpileModule(readFileSync(MODULE_FILE, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exported = {} as SessionStore;
  runInThisContext(`(function (exports) {${outputText}\n})`, { filename: MODULE_FILE })(exported);
  return exported;
}

/** The part of localStorage the store uses, shared by every tab opened against it. */
class FakeStorage {
  readonly items = new Map<string, string>();
  /** A full storage still reads fine but throws on every write. */
  full = false;

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.full) throw new Error("QuotaExceededError: the quota has been exceeded");
    this.items.set(key, value);
  }

  removeItem(key: string): void {
    this.items.delete(key);
  }
}

const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function useStorage(storage: FakeStorage): void {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage });
}

/** A browser with site data blocked throws as soon as localStorage is touched. */
function blockStorage(): void {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError: the operation is insecure");
    },
  });
}

describe("the onboarding session store", () => {
  let storage: FakeStorage;

  beforeEach(() => {
    storage = new FakeStorage();
    useStorage(storage);
  });

  afterEach(() => {
    if (originalLocalStorage) Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  describe("the setup token", () => {
    test("is read from storage, so a token another tab replaced is honoured", () => {
      const first = openTab();
      const second = openTab();
      first.rememberOnboardingToken("org-1", "token-1");
      assert.equal(second.onboardingTokenFor("org-1"), "token-1", "a tab that never stored it still finds it");

      // Resuming a setup in the second tab rotates the token while the first tab still has the old one in memory.
      second.rememberOnboardingToken("org-1", "token-2");
      assert.equal(first.onboardingTokenFor("org-1"), "token-2");
    });

    test("is gone in every tab once one tab forgets it", () => {
      const first = openTab();
      const second = openTab();
      first.rememberOnboardingToken("org-1", "token-1");

      second.forgetOnboardingToken("org-1");

      assert.equal(first.onboardingTokenFor("org-1"), undefined, "not brought back from the first tab's own copy");
      assert.equal(storage.items.size, 0);
    });

    test("is removed by forgetOnboardingTokenIf only while it is still the token that was rejected", () => {
      const first = openTab();
      const second = openTab();
      first.rememberOnboardingToken("org-1", "token-1");

      // Another tab resumed the setup while the request with token-1 was out: the newer token must survive.
      second.rememberOnboardingToken("org-1", "token-2");
      first.forgetOnboardingTokenIf("org-1", "token-1");
      assert.equal(second.onboardingTokenFor("org-1"), "token-2");

      first.forgetOnboardingTokenIf("org-1", "token-2");
      assert.equal(second.onboardingTokenFor("org-1"), undefined);
      assert.equal(storage.items.size, 0);
    });

    test("is kept per organization", () => {
      const tab = openTab();
      tab.rememberOnboardingToken("org-1", "token-1");
      tab.rememberOnboardingToken("org-2", "token-2");

      tab.forgetOnboardingToken("org-1");

      assert.equal(tab.onboardingTokenFor("org-1"), undefined);
      assert.equal(tab.onboardingTokenFor("org-2"), "token-2");
    });

    test("is still read from the key earlier builds stored it under", () => {
      storage.setItem("tdm.onboarding-token.org-1", "stored-by-an-earlier-build");
      assert.equal(openTab().onboardingTokenFor("org-1"), "stored-by-an-earlier-build");
    });

    test("falls back to the tab's own copy when storage can no longer be read", () => {
      const tab = openTab();
      tab.rememberOnboardingToken("org-1", "token-1");

      blockStorage();

      assert.equal(tab.onboardingTokenFor("org-1"), "token-1");
      assert.doesNotThrow(() => tab.forgetOnboardingToken("org-1"));
      assert.equal(tab.onboardingTokenFor("org-1"), undefined);
    });

    test("works for the current page alone when storage is blocked from the start", () => {
      blockStorage();
      const tab = openTab();

      assert.doesNotThrow(() => tab.rememberOnboardingToken("org-1", "token-1"));

      assert.equal(tab.onboardingTokenFor("org-1"), "token-1");
      assert.equal(openTab().onboardingTokenFor("org-1"), undefined, "nothing is shared with another tab");
    });

    test("is served from memory when storage is full, never from an older value left in storage", () => {
      storage.setItem("tdm.onboarding-token.org-1", "token-0");
      storage.full = true;
      const tab = openTab();

      assert.doesNotThrow(() => tab.rememberOnboardingToken("org-1", "token-1"));
      assert.equal(tab.onboardingTokenFor("org-1"), "token-1");

      tab.forgetOnboardingToken("org-1");
      assert.equal(tab.onboardingTokenFor("org-1"), undefined, "the stale value is removed along with the copy in memory");
    });

    test("goes back to following storage once it accepts a write again", () => {
      const first = openTab();
      const second = openTab();
      storage.full = true;
      first.rememberOnboardingToken("org-1", "token-1");

      storage.full = false;
      first.rememberOnboardingToken("org-1", "token-2");
      second.rememberOnboardingToken("org-1", "token-3");

      assert.equal(first.onboardingTokenFor("org-1"), "token-3");
    });
  });

  describe("the identifier hint", () => {
    test("maps an identifier to its organization under its own key prefix", () => {
      const tab = openTab();
      tab.rememberOnboardingOrganization("acme-motors", "org-1");

      assert.equal(tab.onboardingOrganizationFor("acme-motors"), "org-1");
      assert.deepEqual([...storage.items], [["tdm.onboarding-org.acme-motors", "org-1"]], "only the organization id is stored, never a token");
    });

    test("is shared between tabs and forgotten without touching the token", () => {
      const first = openTab();
      const second = openTab();
      first.rememberOnboardingToken("org-1", "token-1");
      first.rememberOnboardingOrganization("acme-motors", "org-1");
      assert.equal(second.onboardingOrganizationFor("acme-motors"), "org-1");

      second.forgetOnboardingOrganization("acme-motors");

      assert.equal(first.onboardingOrganizationFor("acme-motors"), undefined);
      assert.equal(first.onboardingTokenFor("org-1"), "token-1");
    });

    test("an identifier nothing was started for has no hint", () => {
      const tab = openTab();
      tab.rememberOnboardingOrganization("acme-motors", "org-1");
      assert.equal(tab.onboardingOrganizationFor("other-motors"), undefined);
    });

    test("falls back to the tab's own copy when storage is blocked", () => {
      blockStorage();
      const tab = openTab();

      assert.doesNotThrow(() => tab.rememberOnboardingOrganization("acme-motors", "org-1"));
      assert.equal(tab.onboardingOrganizationFor("acme-motors"), "org-1");

      assert.doesNotThrow(() => tab.forgetOnboardingOrganization("acme-motors"));
      assert.equal(tab.onboardingOrganizationFor("acme-motors"), undefined);
    });
  });
});
