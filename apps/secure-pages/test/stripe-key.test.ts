import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { publishableKeyProblem } from "../src/config/stripe-key";

// Made-up keys of the right shape (never real ones).
const TEST_KEY = "pk_test_51Example0000000000000000000000";
const LIVE_KEY = "pk_live_51Example0000000000000000000000";

describe("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY build gate (D-152, docs/ENV.md)", () => {
  it("refuses a staging or production build with no key", () => {
    for (const env of ["staging", "production"]) {
      expect(publishableKeyProblem(env, undefined)).toBeDefined();
      expect(publishableKeyProblem(env, " ")).toBeDefined();
    }
  });

  it("puts a live key only in a production build, and a test key never there", () => {
    expect(publishableKeyProblem("production", LIVE_KEY)).toBeUndefined();
    expect(publishableKeyProblem("production", TEST_KEY)).toBeDefined();
    expect(publishableKeyProblem("staging", LIVE_KEY)).toBeDefined();
    expect(publishableKeyProblem("local", LIVE_KEY)).toBeDefined();
    expect(publishableKeyProblem(undefined, LIVE_KEY)).toBeDefined();
    expect(publishableKeyProblem("staging", TEST_KEY)).toBeUndefined();
    expect(publishableKeyProblem("local", TEST_KEY)).toBeUndefined();
  });

  it("lets a local build go without a key, and refuses anything not a publishable key", () => {
    expect(publishableKeyProblem("local", undefined)).toBeUndefined();
    expect(publishableKeyProblem("local", "")).toBeUndefined();
    for (const bad of ["sk_test_51Example", "rk_test_51Example", "pk_test_", "pk_test_a b"]) {
      expect(publishableKeyProblem("local", bad)).toBeDefined();
    }
  });

  it("is checked by the build, as the Turnstile site key is", () => {
    const config = readFileSync(
      fileURLToPath(new URL("../next.config.ts", import.meta.url)),
      "utf8",
    );
    expect(config).toMatch(
      /publishableKeyProblem\(\s*environment,\s*process\.env\.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,?\s*\)/,
    );
  });

  it("staging builds with a test key; no live key is written in the repository's workflows", () => {
    const workflow = readFileSync(
      fileURLToPath(new URL("../../../.github/workflows/deploy-staging.yml", import.meta.url)),
      "utf8",
    );
    const key = /NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: (\S+)/.exec(workflow)?.[1];
    expect(key).toMatch(/^pk_test_[A-Za-z0-9]+$/);
    expect(publishableKeyProblem("staging", key)).toBeUndefined();
    expect(workflow).not.toMatch(/pk_live_[A-Za-z0-9]/);
  });
});
