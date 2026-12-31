import { describe, expect, it } from "vitest";

import { siteKeyProblem } from "../src/config/site-key";

describe("NEXT_PUBLIC_TURNSTILE_SITE_KEY build gate", () => {
  it("refuses a staging or production build with no site key", () => {
    for (const env of ["staging", "production"]) {
      expect(siteKeyProblem(env, undefined)).toBeDefined();
      expect(siteKeyProblem(env, " ")).toBeDefined();
    }
  });
  it("lets a local build go without one, and any build with one", () => {
    expect(siteKeyProblem("local", undefined)).toBeUndefined();
    expect(siteKeyProblem("production", "0x4AAAAAAAexample")).toBeUndefined();
  });
});
