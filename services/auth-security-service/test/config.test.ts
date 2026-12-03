import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import { checkEnv, EnvError } from "../src/lib/env";

const local = {
  SERVICE_NAME: "auth-security-service",
  ENVIRONMENT: "local",
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_JWKS_URL: "http://127.0.0.1:54321/auth/v1/.well-known/jwks.json",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_made-up-for-tests",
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

  it("accepts a missing publishable key (only the session checks need it, src/index.ts)", () => {
    expect(problemsOf({ ...staging, SUPABASE_PUBLISHABLE_KEY: undefined })).toEqual([]);
  });

  it("accepts only a publishable key, never a secret key, a legacy JWT key or junk", () => {
    for (const key of [
      "sb_secret_made-up-for-tests",
      "eyJhbGciOiJIUzI1NiJ9.e30.made-up",
      "",
      "sb_publishable_",
      "sb_publishable_has spaces in it",
      `sb_publishable_${"x".repeat(201)}`,
    ]) {
      expect(problemsOf({ ...staging, SUPABASE_PUBLISHABLE_KEY: key })).toEqual([
        "SUPABASE_PUBLISHABLE_KEY: invalid",
      ]);
    }
  });

  it("takes PIN peppers as optional, refusing an empty, short, long or spaced one", () => {
    const pepper = "a-made-up-pepper-for-the-config-test-0123456789";
    expect(problemsOf({ ...staging, PIN_PEPPER_V1: pepper, PIN_PEPPER_V2: pepper })).toEqual([]);
    for (const bad of [
      "",
      "x".repeat(31),
      "x".repeat(513),
      `${pepper} with space`,
      `${pepper}\n`,
    ]) {
      expect(problemsOf({ ...staging, PIN_PEPPER_V1: bad })).toEqual(["PIN_PEPPER_V1: invalid"]);
    }
    // The problem names the variable, never the value.
    expect(problemsOf({ ...staging, PIN_PEPPER_V3: "short" }).join()).not.toContain("short");
  });

  it("takes OTP_PEPPER as optional, with a pepper's shape", () => {
    const pepper = "a-made-up-otp-pepper-for-the-config-test-012345";
    expect(problemsOf({ ...staging, OTP_PEPPER: pepper })).toEqual([]);
    for (const bad of ["", "x".repeat(31), `${pepper} with space`]) {
      expect(problemsOf({ ...staging, OTP_PEPPER: bad })).toEqual(["OTP_PEPPER: invalid"]);
    }
  });

  it("takes EMAIL_HASH_KEY_V1 to _V9 as optional, each with a pepper's shape (D-094 item 1, D-095 item 2)", () => {
    const key = "a-made-up-email-hash-key-for-the-config-test-0123";
    for (const version of [1, 2, 9]) {
      const name = `EMAIL_HASH_KEY_V${String(version)}`;
      expect(problemsOf({ ...staging, [name]: key })).toEqual([]);
      for (const bad of ["", "x".repeat(31), `${key} with space`]) {
        expect(problemsOf({ ...staging, [name]: bad })).toEqual([`${name}: invalid`]);
      }
      expect(problemsOf({ ...staging, [name]: "short" }).join()).not.toContain("short");
    }
  });

  it("takes SECURE_LINK_BASE_URL as an https URL ending in /l/, in every environment", () => {
    expect(problemsOf({ ...staging, SECURE_LINK_BASE_URL: "https://heydovo.com/l/" })).toEqual([]);
    expect(problemsOf({ ...local, SECURE_LINK_BASE_URL: "https://localhost:3000/l/" })).toEqual([]);
    for (const bad of [
      "http://heydovo.com/l/",
      "http://localhost:3000/l/",
      "https://heydovo.com/",
      "https://heydovo.com/l",
      "https://heydovo.com/l/?x=1",
      "https://heydovo.com/l/#x",
      "https://user:pass@heydovo.com/l/",
      "not a url",
    ]) {
      expect(problemsOf({ ...staging, SECURE_LINK_BASE_URL: bad })).toEqual([
        "SECURE_LINK_BASE_URL: invalid",
      ]);
    }
  });

  it("takes the passkeys' relying party as an exact https origin and its own host (D-081 B2)", () => {
    const rp = {
      WEBAUTHN_ORIGIN: "https://secure.heydovo.test",
      WEBAUTHN_RP_ID: "secure.heydovo.test",
    };
    expect(problemsOf({ ...staging, ...rp })).toEqual([]);
    expect(
      problemsOf({
        ...local,
        WEBAUTHN_ORIGIN: "http://localhost:3000",
        WEBAUTHN_RP_ID: "localhost",
      }),
    ).toEqual([]);
    // Neither set: passkeys answer UNAVAILABLE, everything else serves.
    expect(problemsOf(staging)).toEqual([]);
    for (const bad of [
      { WEBAUTHN_ORIGIN: rp.WEBAUTHN_ORIGIN },
      { WEBAUTHN_RP_ID: rp.WEBAUTHN_RP_ID },
      { ...rp, WEBAUTHN_RP_ID: "heydovo.test" },
      { ...rp, WEBAUTHN_ORIGIN: "https://secure.heydovo.test/" },
      { ...rp, WEBAUTHN_ORIGIN: "https://secure.heydovo.test/l" },
      { ...rp, WEBAUTHN_ORIGIN: "http://secure.heydovo.test" },
      { WEBAUTHN_ORIGIN: "http://localhost:3000", WEBAUTHN_RP_ID: "localhost" },
    ]) {
      expect(problemsOf({ ...staging, ...bad }), JSON.stringify(bad)).not.toEqual([]);
    }
  });

  it("refuses the bare apex as the relying party outside local: staging and production share it (D-093 review)", () => {
    const apex = { WEBAUTHN_ORIGIN: "https://heydovo.com", WEBAUTHN_RP_ID: "heydovo.com" };
    expect(problemsOf({ ...staging, ...apex })).toEqual(["WEBAUTHN_RP_ID: invalid"]);
    expect(
      problemsOf({
        ...staging,
        WEBAUTHN_ORIGIN: "https://secure.heydovo.com",
        WEBAUTHN_RP_ID: "secure.heydovo.com",
      }),
    ).toEqual([]);
  });
});
