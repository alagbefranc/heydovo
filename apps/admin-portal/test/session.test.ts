import { afterEach, describe, expect, it, vi } from "vitest";

import {
  COOKIES,
  IDLE_S,
  clearCookie,
  hasNoStore,
  idleDeadline,
  isAal2,
  readCookies,
  readRefresh,
  refreshCookie,
  sameOrigin,
  setCookie,
  tokenClaims,
} from "../src/worker/session";

/** An unsigned token with these claims: only the payload is read here (the gateway checks the signature). */
function jwt(claims: object): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "ES256", typ: "JWT" })}.${part(claims)}.c2ln`;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("session cookies (D-167, D-247)", () => {
  it("are the staff portal's own __Host- cookies: HttpOnly, Secure, SameSite=Strict, whole site", () => {
    const names = Object.values(COOKIES);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^__Host-ap-/);
    expect(setCookie(COOKIES.access, "abc", 3600)).toBe(
      "__Host-ap-at=abc; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Strict",
    );
    expect(clearCookie(COOKIES.refresh)).toBe(
      "__Host-ap-rt=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict",
    );
  });

  it("refuses a value a cookie cannot carry", () => {
    expect(() => setCookie(COOKIES.access, "a;b", 1)).toThrow();
    expect(() => setCookie(COOKIES.access, "a b", 1)).toThrow();
  });

  it("reads the Cookie header", () => {
    const cookies = readCookies("__Host-ap-at=one; other=x;__Host-ap-rt=two");
    expect(cookies.get(COOKIES.access)).toBe("one");
    expect(cookies.get(COOKIES.refresh)).toBe("two");
    expect(readCookies(null).size).toBe(0);
  });
});

describe("the 30-minute idle deadline (D-084 item 3)", () => {
  it("is 30 minutes from the person's last use, and the cookie goes with it", () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    expect(IDLE_S).toBe(30 * 60);
    expect(idleDeadline()).toBe(1_800_000_000 + 1_800);
    const cookie = refreshCookie("tok.en", idleDeadline());
    expect(cookie).toContain(`${COOKIES.refresh}=1800001800.tok.en; Path=/; Max-Age=1800;`);
    expect(readRefresh("1800001800.tok.en")).toEqual({ token: "tok.en", deadlineS: 1_800_001_800 });
  });

  it("is over at the deadline, and a changed one never lasts past 30 minutes from now", () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    expect(readRefresh("1800000000.t")).toBeUndefined();
    expect(readRefresh("1799999999.t")).toBeUndefined();
    expect(readRefresh("999999999999.t")?.deadlineS).toBe(1_800_001_800);
    for (const odd of [undefined, "", "t", ".t", "1800001000.", "x.t"])
      expect(readRefresh(odd)).toBeUndefined();
  });
});

describe("what a token says", () => {
  it("reads the claims the Worker needs", () => {
    expect(
      tokenClaims(
        jwt({
          aal: "aal1",
          exp: 1,
          session_id: "s-1",
          email: "ada@example.com",
          amr: [{ method: "password", timestamp: 1_700_000_000 }],
        }),
      ),
    ).toEqual({
      aal: "aal1",
      exp: 1,
      sessionId: "s-1",
      email: "ada@example.com",
      passwordAt: 1_700_000_000,
      store: false,
    });
  });

  it("reads an email with an accent as it was written", () => {
    expect(tokenClaims(jwt({ email: "andré@example.com" }))?.email).toBe("andré@example.com");
  });

  it("takes the oldest password time: a token cannot be made younger by naming it twice", () => {
    const amr = [
      { method: "password", timestamp: 200 },
      { method: "password", timestamp: 100 },
      { method: "totp", timestamp: 50 },
      { method: "password", timestamp: "300" },
      null,
    ];
    expect(tokenClaims(jwt({ amr }))?.passwordAt).toBe(100);
    expect(tokenClaims(jwt({ amr: [{ method: "totp", timestamp: 1 }] }))?.passwordAt).toBe(
      undefined,
    );
  });

  it("is nothing for what is not a token", () => {
    for (const odd of ["", "a.b", "a.b.c", `x.${Buffer.from("[]").toString("base64url")}`])
      expect(tokenClaims(odd)).toBeNull();
    expect(isAal2("nope")).toBe(false);
    expect(hasNoStore("nope")).toBe(false);
  });

  it("knows a two-step session, and an account that belongs to a store", () => {
    expect(isAal2(jwt({ aal: "aal2" }))).toBe(true);
    expect(isAal2(jwt({ aal: "aal1" }))).toBe(false);
    expect(hasNoStore(jwt({}))).toBe(true);
    expect(hasNoStore(jwt({ app_metadata: { vendor_ids: [], vendor_role: null } }))).toBe(true);
    for (const meta of [{ vendor_ids: ["v"] }, { vendor_role: "staff" }, { vendor_ids: 7 }])
      expect(hasNoStore(jwt({ app_metadata: meta })), JSON.stringify(meta)).toBe(false);
  });
});

describe("the Origin check", () => {
  it("is this exact origin only", () => {
    const from = (origin?: string) =>
      new Request("https://admin.example/auth/sign-out", {
        method: "POST",
        ...(origin === undefined ? {} : { headers: { origin } }),
      });
    expect(sameOrigin(from("https://admin.example"))).toBe(true);
    for (const o of [undefined, "null", "http://admin.example", "https://admin.example:8443"])
      expect(sameOrigin(from(o))).toBe(false);
  });
});
