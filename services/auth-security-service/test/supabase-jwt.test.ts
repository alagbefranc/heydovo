import { describe, expect, it } from "vitest";

import {
  CLOCK_SKEW_S,
  FAILED_REFRESH_BACKOFF_MS,
  jwksInit,
  KEYS_TTL_MS,
  STALE_GRACE_MS,
  UNKNOWN_KID_REFETCH_MS,
} from "../src/supabase-jwt";
import {
  claimsFor,
  fakeJwks,
  fixedClock,
  jsonPart,
  JWKS_URL,
  newSigningKey,
  NOW_S,
  signEs256,
  signHs256WithPublicKey,
  verifierWith,
} from "./helpers";

const invalid = { code: "SESSION_INVALID", status: 401 };
const unavailable = { code: "UNAVAILABLE", status: 503 };

async function setup() {
  const key = await newSigningKey();
  const jwks = fakeJwks([key.publicJwk]);
  const clock = fixedClock();
  const verifier = verifierWith(jwks, clock);
  const user = crypto.randomUUID();
  return { key, jwks, clock, verifier, user };
}

describe("the Supabase session verifier", () => {
  it("accepts an ES256 token signed by the project's key, with Supabase's claims", async () => {
    const { key, verifier, user, jwks } = await setup();
    const claims = await verifier.verify(await signEs256(key, claimsFor(user)));
    expect(claims.sub).toBe(user);
    expect(claims.aal).toBe("aal2");
    expect(jwks.urls).toEqual([JWKS_URL]);
  });

  it("accepts `aud` as a list that holds authenticated", async () => {
    const { key, verifier, user } = await setup();
    const token = await signEs256(key, claimsFor(user, { aud: ["other", "authenticated"] }));
    await expect(verifier.verify(token)).resolves.toMatchObject({ sub: user });
  });

  it('refuses alg "none" (no signature)', async () => {
    const { key, verifier, user } = await setup();
    const unsigned = `${jsonPart({ alg: "none", typ: "JWT", kid: key.kid })}.${jsonPart(claimsFor(user))}.`;
    await expect(verifier.verify(unsigned)).rejects.toMatchObject(invalid);
    const withJunk = `${jsonPart({ alg: "none", kid: key.kid })}.${jsonPart(claimsFor(user))}.AAAA`;
    await expect(verifier.verify(withJunk)).rejects.toMatchObject(invalid);
  });

  it("refuses HS256 signed with the public key as the secret (algorithm confusion)", async () => {
    const { key, verifier, user, jwks } = await setup();
    await expect(
      verifier.verify(await signHs256WithPublicKey(key, claimsFor(user))),
    ).rejects.toMatchObject(invalid);
    // Refused on the header alone: no key was even fetched.
    expect(jwks.calls).toBe(0);
  });

  it("refuses RS256, ES384 and an ES256 header with `crit`", async () => {
    const { key, verifier, user } = await setup();
    for (const alg of ["RS256", "ES384", "es256", "EdDSA"]) {
      const token = await signEs256(key, claimsFor(user), { alg });
      await expect(verifier.verify(token)).rejects.toMatchObject(invalid);
    }
    const crit = await signEs256(key, claimsFor(user), { crit: ["exp"] });
    await expect(verifier.verify(crit)).rejects.toMatchObject(invalid);
  });

  it("refuses a kid the JWKS does not hold, and a token with no kid", async () => {
    const { key, verifier, user } = await setup();
    const stranger = await newSigningKey();
    await expect(verifier.verify(await signEs256(stranger, claimsFor(user)))).rejects.toMatchObject(
      invalid,
    );
    const noKid = await signEs256(key, claimsFor(user), { kid: undefined });
    await expect(verifier.verify(noKid)).rejects.toMatchObject(invalid);
  });

  it("refuses a token signed by another key under the project's kid (bad signature)", async () => {
    const { key, verifier, user } = await setup();
    const impostor = await newSigningKey(key.kid);
    await expect(verifier.verify(await signEs256(impostor, claimsFor(user)))).rejects.toMatchObject(
      invalid,
    );
  });

  it("refuses tampered claims and a truncated or altered signature", async () => {
    const { key, verifier, user } = await setup();
    const token = await signEs256(key, claimsFor(user));
    const [head, , signature] = token.split(".") as [string, string, string];
    const forged = jsonPart(claimsFor(crypto.randomUUID()));
    await expect(verifier.verify(`${head}.${forged}.${signature}`)).rejects.toMatchObject(invalid);
    await expect(
      verifier.verify(`${head}.${forged}.${signature.slice(0, -4)}`),
    ).rejects.toMatchObject(invalid);
    const flipped = signature.startsWith("A") ? `B${signature.slice(1)}` : `A${signature.slice(1)}`;
    await expect(
      verifier.verify(`${head}.${token.split(".")[1] ?? ""}.${flipped}`),
    ).rejects.toMatchObject(invalid);
  });

  it("refuses an expired token, and allows only the clock skew past `exp`", async () => {
    const { key, verifier, user } = await setup();
    const expired = await signEs256(key, claimsFor(user, { exp: NOW_S - CLOCK_SKEW_S }));
    await expect(verifier.verify(expired)).rejects.toMatchObject(invalid);
    const withinSkew = await signEs256(key, claimsFor(user, { exp: NOW_S - CLOCK_SKEW_S + 5 }));
    await expect(verifier.verify(withinSkew)).resolves.toBeDefined();
  });

  it("refuses `nbf` or `iat` in the future", async () => {
    const { key, verifier, user } = await setup();
    const notYet = await signEs256(key, claimsFor(user, { nbf: NOW_S + CLOCK_SKEW_S + 10 }));
    await expect(verifier.verify(notYet)).rejects.toMatchObject(invalid);
    const issuedLater = await signEs256(key, claimsFor(user, { iat: NOW_S + CLOCK_SKEW_S + 10 }));
    await expect(verifier.verify(issuedLater)).rejects.toMatchObject(invalid);
  });

  it("refuses another issuer (another project, or Supabase's legacy `supabase`)", async () => {
    const { key, verifier, user } = await setup();
    for (const iss of [
      "https://another-project.supabase.test/auth/v1",
      "supabase",
      "https://project-under-test.supabase.test/auth/v1/",
      "https://project-under-test.supabase.test",
    ]) {
      await expect(
        verifier.verify(await signEs256(key, claimsFor(user, { iss }))),
      ).rejects.toMatchObject(invalid);
    }
  });

  it("refuses another audience, the anon or service role, and an anonymous sign-in", async () => {
    const { key, verifier, user } = await setup();
    for (const overrides of [
      { aud: "anon" },
      { aud: ["anon"] },
      { role: "anon" },
      { role: "service_role" },
      { is_anonymous: true },
      { sub: "not-a-uuid" },
      { exp: undefined },
    ]) {
      await expect(
        verifier.verify(await signEs256(key, claimsFor(user, overrides))),
      ).rejects.toMatchObject(invalid);
    }
  });

  it("refuses malformed tokens without fetching keys", async () => {
    const { verifier, jwks } = await setup();
    for (const token of ["", "a.b", "a.b.c.d", "a.b!.c", "x".repeat(5000), "e30.e30.e30"]) {
      await expect(verifier.verify(token)).rejects.toMatchObject(invalid);
    }
    expect(jwks.calls).toBe(0);
  });

  it("caches the keys: one fetch for many sessions within 10 minutes, a new one after", async () => {
    const { key, verifier, user, jwks, clock } = await setup();
    const token = await signEs256(key, claimsFor(user, { exp: NOW_S + 3000 }));
    await verifier.verify(token);
    await verifier.verify(token);
    expect(jwks.calls).toBe(1);
    clock.advance(KEYS_TTL_MS);
    await verifier.verify(token);
    expect(jwks.calls).toBe(2);
  });

  it("refetches for an unknown kid (a rotation), at most once a minute", async () => {
    const { key, verifier, user, jwks, clock } = await setup();
    await verifier.verify(await signEs256(key, claimsFor(user)));
    const rotated = await newSigningKey();
    const token = await signEs256(rotated, claimsFor(user));
    // Within the minute: refused without asking again.
    await expect(verifier.verify(token)).rejects.toMatchObject(invalid);
    expect(jwks.calls).toBe(1);
    clock.advance(UNKNOWN_KID_REFETCH_MS);
    jwks.setKeys([key.publicJwk, rotated.publicJwk]);
    await expect(verifier.verify(token)).resolves.toMatchObject({ sub: user });
    expect(jwks.calls).toBe(2);
  });

  it("fails closed (UNAVAILABLE) when no key can be had", async () => {
    for (const failure of [503, 302, "network", "garbage"] as const) {
      const { key, verifier, user, jwks } = await setup();
      jwks.fail(failure);
      await expect(verifier.verify(await signEs256(key, claimsFor(user)))).rejects.toMatchObject(
        unavailable,
      );
    }
  });

  it("refuses a token that lives longer than an hour, or has no iat (AUTH.md §3)", async () => {
    const { key, verifier, user } = await setup();
    const long = await signEs256(key, claimsFor(user, { iat: NOW_S - 60, exp: NOW_S - 60 + 3601 }));
    await expect(verifier.verify(long)).rejects.toMatchObject(invalid);
    const hour = await signEs256(key, claimsFor(user, { iat: NOW_S - 60, exp: NOW_S - 60 + 3600 }));
    await expect(verifier.verify(hour)).resolves.toBeDefined();
    const noIat = await signEs256(key, claimsFor(user, { iat: undefined }));
    await expect(verifier.verify(noIat)).rejects.toMatchObject(invalid);
  });

  it("uses a key only when key_ops, if present, allows verify", async () => {
    const { key, user } = await setup();
    const token = await signEs256(key, claimsFor(user));
    const signOnly = verifierWith(
      fakeJwks([{ ...key.publicJwk, key_ops: ["sign"] }]),
      fixedClock(),
    );
    await expect(signOnly.verify(token)).rejects.toMatchObject(unavailable);
    const verifyOk = verifierWith(
      fakeJwks([{ ...key.publicJwk, key_ops: ["verify"] }]),
      fixedClock(),
    );
    await expect(verifyOk.verify(token)).resolves.toBeDefined();
    const noAlgNoUse = verifierWith(
      fakeJwks([{ kty: "EC", crv: "P-256", x: key.publicJwk.x, y: key.publicJwk.y, kid: key.kid }]),
      fixedClock(),
    );
    await expect(noAlgNoUse.verify(token)).resolves.toBeDefined();
  });

  it("refuses a JWKS response over 64 KiB", async () => {
    const { key, user, jwks, verifier } = await setup();
    const padding = "x".repeat(64 * 1024);
    jwks.setBody(JSON.stringify({ keys: [key.publicJwk], padding }));
    await expect(verifier.verify(await signEs256(key, claimsFor(user)))).rejects.toMatchObject(
      unavailable,
    );
  });

  it("ignores keys that are not EC P-256 ES256 signing keys; none left is UNAVAILABLE", async () => {
    const { key, user } = await setup();
    const clock = fixedClock();
    const jwks = fakeJwks([
      { ...key.publicJwk, alg: "RS256" },
      { ...key.publicJwk, use: "enc" },
      { ...key.publicJwk, crv: "P-384" },
      { kid: key.kid, kty: "oct", k: "c2hhcmVkLXNlY3JldA" },
      { ...key.publicJwk, x: undefined },
    ]);
    const verifier = verifierWith(jwks, clock);
    await expect(verifier.verify(await signEs256(key, claimsFor(user)))).rejects.toMatchObject(
      unavailable,
    );
  });

  it("keeps the previous keys for a bounded grace while the JWKS fails, then fails closed", async () => {
    const { key, verifier, user, jwks, clock } = await setup();
    const sign = () =>
      signEs256(
        key,
        claimsFor(user, { iat: clock.now() / 1000 - 1, exp: clock.now() / 1000 + 600 }),
      );
    await verifier.verify(await sign());
    jwks.fail(500);
    clock.advance(KEYS_TTL_MS + 1);
    await expect(verifier.verify(await sign())).resolves.toBeDefined();
    const callsAfterFailure = jwks.calls;
    // A failed refresh is not retried for 10 seconds.
    await verifier.verify(await sign());
    expect(jwks.calls).toBe(callsAfterFailure);
    clock.advance(FAILED_REFRESH_BACKOFF_MS);
    await verifier.verify(await sign());
    expect(jwks.calls).toBe(callsAfterFailure + 1);
    clock.advance(STALE_GRACE_MS);
    await expect(verifier.verify(await sign())).rejects.toMatchObject(unavailable);
  });

  it("asks for the keys with redirects off and a timeout (a Request the runtime accepts)", () => {
    const init = jwksInit();
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(() => new Request(JWKS_URL, init)).not.toThrow();
  });
});
