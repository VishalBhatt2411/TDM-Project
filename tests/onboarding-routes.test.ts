import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { runInThisContext } from "node:vm";
import ts from "typescript";

type SetupStep = "connected_app" | "credentials" | "connecting";
interface EmailedLink {
  organizationId: string;
  token: string;
}
interface Routes {
  onboardingStepRoute(organizationId: string, step: SetupStep): string;
  readEmailedLink(hash: string): EmailedLink;
  isWellFormedEmailedLink(link: EmailedLink): boolean;
}

const MODULE_FILE = path.join(__dirname, "..", "apps", "web", "src", "lib", "onboarding-routes.ts");

/** The web package is an ES-module package, so the import-free module is compiled to CommonJS and run here. */
function load(): Routes {
  const { outputText } = ts.transpileModule(readFileSync(MODULE_FILE, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exported = {} as Routes;
  runInThisContext(`(function (exports) {${outputText}\n})`, { filename: MODULE_FILE })(exported);
  return exported;
}

const ORG = "0b9f3c1e-5d2a-4f7b-8c6d-1a2b3c4d5e6f";
const TOKEN = "a".repeat(64);
const routes = load();

describe("onboardingStepRoute", () => {
  test("maps each step to its wizard page", () => {
    assert.equal(routes.onboardingStepRoute(ORG, "connected_app"), `/onboarding/${ORG}/connected-app`);
    assert.equal(routes.onboardingStepRoute(ORG, "credentials"), `/onboarding/${ORG}/credentials`);
    assert.equal(routes.onboardingStepRoute(ORG, "connecting"), `/onboarding/${ORG}/connecting`);
  });

  test("falls back to the first step for a step it does not know", () => {
    assert.equal(routes.onboardingStepRoute(ORG, "from_a_newer_api" as SetupStep), `/onboarding/${ORG}/connected-app`);
  });
});

describe("emailed links", () => {
  const parse = (hash: string) => routes.readEmailedLink(hash);
  const wellFormed = (hash: string) => routes.isWellFormedEmailedLink(parse(hash));

  test("a valid link is read and accepted", () => {
    const link = parse(`#org=${ORG}&token=${TOKEN}`);
    assert.deepEqual({ ...link }, { organizationId: ORG, token: TOKEN });
    assert.equal(routes.isWellFormedEmailedLink(link), true);
  });

  test("a missing organization is rejected", () => {
    assert.equal(parse(`#token=${TOKEN}`).organizationId, "");
    assert.equal(wellFormed(`#token=${TOKEN}`), false);
  });

  test("a missing token is rejected", () => {
    assert.equal(parse(`#org=${ORG}`).token, "");
    assert.equal(wellFormed(`#org=${ORG}`), false);
  });

  test("an uppercase or short token is rejected", () => {
    assert.equal(wellFormed(`#org=${ORG}&token=${"A".repeat(64)}`), false);
    assert.equal(wellFormed(`#org=${ORG}&token=${"a".repeat(63)}`), false);
  });

  test("extra parameters are ignored", () => {
    assert.equal(wellFormed(`#org=${ORG}&token=${TOKEN}&utm=1`), true);
  });

  test("an uppercase organization id is accepted", () => {
    assert.equal(wellFormed(`#org=${ORG.toUpperCase()}&token=${TOKEN}`), true);
  });

  test("an empty fragment yields empty values", () => {
    assert.deepEqual({ ...parse("") }, { organizationId: "", token: "" });
  });
});
