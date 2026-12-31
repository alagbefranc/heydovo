import { describe, expect, it } from "vitest";

import {
  COOKIES,
  clearCookie,
  hasNoStore,
  isAal2,
  readCookies,
  sameOrigin,
  setCookie,
  tokenClaims,
} from "../src/worker/session";

/** An unsigned token with these claims: only the payload is read here (the gateway checks the signature). */
function jwt(claims: object): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "ES256", typ: "JWT" })}.${part(claims)}.c2ln`;
}

describe("session cookies (D-167)", () => {
  it("are __Host- cookies, HttpOnly, Secure, SameSite=Strict, on the whole site", () => {
    for (const name of Object.values(COOKIES)) expect(name.startsWith("__Host-")).toBe(true);
    const header = setCookie(COOKIES.access, "abc", 3600);
    expect(header).toBe(
      "__Host-vp-at=abc; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Strict",
    );
  });

  it("clears with Max-Age=0 and the same attributes", () => {
    expect(clearCookie(COOKIES.refresh)).toBe(
      "__Host-vp-rt=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict",
    );
  });

  it("refuses a value a cookie cannot carry", () => {
    expect(() => setCookie(COOKIES.access, "a;b", 1)).toThrow();
    expect(() => setCookie(COOKIES.access, "a b", 1)).toThrow();
  });

  it("reads the Cookie header", () => {
    const cookies = readCookies("__Host-vp-at=one; other=x;__Host-vp-rt=two");
    expect(cookies.get(COOKIES.access)).toBe("one");
    expect(cookies.get(COOKIES.refresh)).toBe("two");
    expect(readCookies(null).size).toBe(0);
  });
});

describe("token claims", () => {
  it("reads aal, exp and session_id from the payload", () => {
    expect(tokenClaims(jwt({ aal: "aal2", exp: 10, session_id: "s" }))).toEqual({
      aal: "aal2",
      exp: 10,
      sessionId: "s",
      store: false,
    });
  });

  it("reads when the newest authenticator code was accepted, and nothing else in its place", () => {
    const at = (amr: unknown) => tokenClaims(jwt({ amr }))?.twoFactorAt;
    const totp = (timestamp: unknown) => ({ method: "totp", timestamp });
    expect(at([{ method: "password", timestamp: 90 }, totp(20), totp(50), totp(30)])).toBe(50);
    for (const none of [
      undefined,
      "totp",
      {},
      [],
      [null, "totp", 7],
      [{ method: "password", timestamp: 90 }],
      [totp("50"), totp(0), totp(-1), totp(null), totp(undefined)],
    ]) {
      expect(at(none), JSON.stringify(none)).toBeUndefined();
    }
  });

  it("tells an account with no store from any other, and never reads an odd shape as 'none'", () => {
    const withMeta = (app_metadata: unknown) => jwt({ aal: "aal1", app_metadata });
    for (const none of [
      undefined,
      {},
      { provider: "email" },
      { vendor_ids: [], vendor_role: "" },
    ]) {
      expect(hasNoStore(withMeta(none)), JSON.stringify(none)).toBe(true);
    }
    for (const store of [
      { vendor_ids: ["v"], vendor_role: "owner" },
      { vendor_ids: ["v"] },
      { vendor_role: "staff" },
      { vendor_ids: "v" },
      { vendor_ids: {} },
      { vendor_role: 1 },
    ]) {
      expect(hasNoStore(withMeta(store)), JSON.stringify(store)).toBe(false);
    }
    expect(hasNoStore("garbage")).toBe(false);
  });

  it("reads the person's role in the store, and only when it is a word", () => {
    const role = (vendor_role: unknown) =>
      tokenClaims(jwt({ app_metadata: { vendor_ids: ["v"], vendor_role } }))?.role;
    expect(role("owner")).toBe("owner");
    expect(role("staff")).toBe("staff");
    for (const odd of [undefined, null, 1, ["owner"], { owner: true }]) {
      expect(role(odd), JSON.stringify(odd)).toBeUndefined();
    }
    expect(tokenClaims(jwt({ vendor_role: "owner" }))?.role).toBeUndefined();
  });

  it("is null for anything that is not a three-part JWT with a JSON payload", () => {
    expect(tokenClaims("garbage")).toBeNull();
    expect(tokenClaims("a.b.c")).toBeNull();
    expect(tokenClaims("")).toBeNull();
  });

  it("counts only aal2 as signed in with two steps (AUTH.md §3)", () => {
    expect(isAal2(jwt({ aal: "aal2" }))).toBe(true);
    expect(isAal2(jwt({ aal: "aal1" }))).toBe(false);
    expect(isAal2(jwt({}))).toBe(false);
    expect(isAal2("garbage")).toBe(false);
  });
});

describe("the Origin check on every state-changing request (CSRF)", () => {
  const post = (origin?: string) =>
    new Request("https://vendors.heydovo.com/auth/sign-in", {
      method: "POST",
      headers: origin === undefined ? {} : { origin },
    });

  it("accepts only this exact origin", () => {
    expect(sameOrigin(post("https://vendors.heydovo.com"))).toBe(true);
  });

  it("refuses another origin, a look-alike, null and none", () => {
    expect(sameOrigin(post("https://evil.example"))).toBe(false);
    expect(sameOrigin(post("https://vendors.heydovo.com.evil.example"))).toBe(false);
    expect(sameOrigin(post("http://vendors.heydovo.com"))).toBe(false);
    expect(sameOrigin(post("null"))).toBe(false);
    expect(sameOrigin(post())).toBe(false);
  });
});
