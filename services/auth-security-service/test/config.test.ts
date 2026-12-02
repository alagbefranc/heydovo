import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import { checkEnv, EnvError } from "../src/lib/env";

const local = {
  SERVICE_NAME: "auth-security-service",
  ENVIRONMENT: "local",
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_JWKS_URL: "http://127.0.0.1:54321/auth/v1/.well-known/jwks.json",
};
const staging = {
  ...local,
  ENVIRONMENT: "staging",
  SUPABASE_URL: "https://project-under-test.supabase.test",
  SUPABASE_JWKS_URL: "https://project-under-test.supabase.test/auth/v1/.well-known/jwks.json",
};

const problemsOf = (env: unknown): readonly string[] => {
  try {
    checkEnv(Config, env);
  } catch (error) {
    if (error instanceof EnvError) return error.problems;
    throw error;
  }
  return [];
};

describe("Config", () => {
  it("accepts the local and a staging configuration", () => {
    expect(problemsOf(local)).toEqual([]);
    expect(problemsOf(staging)).toEqual([]);
  });

  it("refuses missing Supabase variables", () => {
    expect(problemsOf({ ...staging, SUPABASE_URL: undefined })).toContain("SUPABASE_URL: missing");
    expect(problemsOf({ ...staging, SUPABASE_JWKS_URL: undefined })).toContain(
      "SUPABASE_JWKS_URL: missing",
    );
  });

  it("refuses plain http outside local development", () => {
    expect(problemsOf({ ...local, ENVIRONMENT: "staging" })).toEqual(
      expect.arrayContaining(["SUPABASE_URL: invalid", "SUPABASE_JWKS_URL: invalid"]),
    );
  });

  it("refuses a SUPABASE_URL with a path, a trailing slash or credentials", () => {
    for (const url of [
      `${staging.SUPABASE_URL}/auth/v1`,
      `${staging.SUPABASE_URL}/`,
      "https://user:pw@project-under-test.supabase.test",
    ]) {
      expect(problemsOf({ ...staging, SUPABASE_URL: url })).toContain("SUPABASE_URL: invalid");
    }
  });

  it("refuses keys from another origin than the project, or with a query", () => {
    for (const url of [
      "https://elsewhere.example/auth/v1/.well-known/jwks.json",
      "http://project-under-test.supabase.test/auth/v1/.well-known/jwks.json",
      `${staging.SUPABASE_JWKS_URL}?x=1`,
    ]) {
      expect(problemsOf({ ...staging, SUPABASE_JWKS_URL: url })).toContain(
        "SUPABASE_JWKS_URL: invalid",
      );
    }
  });
});
