import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type PortalEnv,
  type RateLimit,
  clientIpKey,
  portalWorker,
} from "../src/worker/portal-worker";
import { COOKIES } from "../src/worker/session";

/**
 * The Worker's own decisions around Supabase Auth and the gateway (review of PR #129: H1, M1-M3,
 * L1-L5, L8). Supabase Auth and api-gateway are scripted here: what they answer is the input, what
 * the Worker does with it (cookies, codes, which upstream calls it makes) is what is tested. The
 * same paths run against the real stack in e2e-real/ where it can produce them.
 *
 * The rate limiters stand in for Workers rate limiting bindings (`limit({ key })`), counting per
 * key with no window: enough to see which key each request is counted under and what happens
 * past the limit. The real bindings run in the Worker build under `pnpm test:e2e`.
 */

const ORIGIN = "https://vendors.heydovo.com";
const SUPABASE = "https://project.supabase.test";

class Limiter implements RateLimit {
  readonly keys: string[] = [];
  constructor(private readonly max: number) {}
  limit({ key }: { key: string }): Promise<{ success: boolean }> {
    this.keys.push(key);
    return Promise.resolve({ success: this.keys.filter((k) => k === key).length <= this.max });
  }
}

interface Call {
  path: string;
  auth: string | null;
  body: string;
}

let calls: Call[] = [];
let answers: Record<string, () => Response> = {};
let gatewayCalls = 0;
let gatewayAnswer: () => Response = () => Response.json({ ok: true });
let env: PortalEnv & {
  VP_AUTH_IP_LIMIT: Limiter;
  VP_AUTH_ACCOUNT_LIMIT: Limiter;
  VP_AUTH_CODE_LIMIT: Limiter;
};

const inner = {
  fetch: (): Promise<Response> =>
    Promise.resolve(
      new Response("<!doctype html><title>page</title>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    ),
};
const worker = portalWorker(inner, { buildEnvironment: "local" });

function jwt(claims: object): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "ES256" })}.${part(claims)}.c2ln`;
}
const now = () => Math.floor(Date.now() / 1000);
const token = (aal: string, sessionId: string, expIn = 3_600) =>
  jwt({ aal, exp: now() + expIn, session_id: sessionId });

function pendingCookie(a: string, n?: number): string {
  const value = Buffer.from(
    JSON.stringify({ a, r: "rt-pending", f: "factor-1", ...(n === undefined ? {} : { n }) }),
  ).toString("base64url");
  return `${COOKIES.pending}=${value}`;
}

function post(path: string, body: unknown, cookie?: string, extra: Record<string, string> = {}) {
  const request = new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.7",
      ...(cookie === undefined ? {} : { cookie }),
      ...extra,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  // As Cloudflare's edge marks a request it received (the IP header is then trusted).
  Object.defineProperty(request, "cf", { value: {} });
  return worker.fetch(request, env, {});
}

const errorOf = async (r: Response) =>
  ((await r.json()) as { error: { code: string; requestId: string } }).error;
const setCookies = (r: Response) => r.headers.getSetCookie();
const cleared = (r: Response, name: string) =>
  setCookies(r).some((c) => c.startsWith(`${name}=;`) && c.includes("Max-Age=0"));
/** A refresh cookie as the Worker writes it: the idle deadline, then the token. */
const rt = (value: string) => `${COOKIES.refresh}=${String(now() + 3_600)}.${value}`;
const refreshTokenIn = (r: Response) => setTo(r, COOKIES.refresh)?.replace(/^\d+\./, "");
const refreshMaxAge = (r: Response) =>
  Number(/Max-Age=(\d+)/.exec(setCookies(r).find((c) => c.startsWith(COOKIES.refresh)) ?? "")?.[1]);
const setTo = (r: Response, name: string) =>
  setCookies(r)
    .find((c) => c.startsWith(`${name}=`) && !c.includes("Max-Age=0"))
    ?.split(";")[0]
    ?.slice(name.length + 1);

beforeEach(() => {
  calls = [];
  answers = {};
  gatewayCalls = 0;
  gatewayAnswer = () => Response.json({ ok: true });
  env = {
    ENVIRONMENT: "local",
    SUPABASE_URL: SUPABASE,
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test-made-up-key",
    API_GATEWAY: {
      fetch: () => {
        gatewayCalls += 1;
        return Promise.resolve(gatewayAnswer());
      },
    },
    VP_AUTH_IP_LIMIT: new Limiter(30),
    VP_AUTH_ACCOUNT_LIMIT: new Limiter(10),
    VP_AUTH_CODE_LIMIT: new Limiter(5),
  };
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = `${url.pathname}${url.search}`.replace("/auth/v1", "");
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ path, auth: headers.get("authorization"), body });
    const key = Object.keys(answers).find((p) => path.startsWith(p));
    const answer = key === undefined ? undefined : answers[key];
    return Promise.resolve(answer === undefined ? new Response(null, { status: 204 }) : answer());
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("H1: rate limits on /auth/*", () => {
  it("counts every auth request per client IP and refuses past the limit before Supabase", async () => {
    env.VP_AUTH_IP_LIMIT = new Limiter(2);
    await post("/auth/sign-in", { email: "a@example.com", password: "pw", turnstileToken: "t" });
    await post("/auth/sign-in", { email: "b@example.com", password: "pw", turnstileToken: "t" });
    const before = calls.length;
    const res = await post("/auth/sign-in", {
      email: "c@example.com",
      password: "pw",
      turnstileToken: "t",
    });
    expect(res.status).toBe(429);
    expect((await errorOf(res)).code).toBe("RATE_LIMITED");
    expect(calls.length).toBe(before);
    expect(env.VP_AUTH_IP_LIMIT.keys.every((k) => k === "ip|203.0.113.7")).toBe(true);
  });

  it("counts apply per client IP too (the gateway sees no client IP through the binding)", async () => {
    env.VP_AUTH_IP_LIMIT = new Limiter(1);
    const session = `${COOKIES.access}=${token("aal2", "s-1")}; ${rt("rt-1")}`;
    expect((await post("/api/vendor-service/apply", {}, session)).status).toBe(200);
    const res = await post("/api/vendor-service/apply", {}, session);
    expect(res.status).toBe(429);
    expect((await errorOf(res)).code).toBe("RATE_LIMITED");
    expect(gatewayCalls).toBe(1);
    // Reads are not counted.
    expect((await post("/api/vendor-service/getVendor", {}, session)).status).toBe(200);
  });

  it("counts both uploads per client IP before reading the body (D-194 M1)", async () => {
    env.VP_AUTH_IP_LIMIT = new Limiter(1);
    const session = `${COOKIES.access}=${token("aal2", "s-1")}; ${rt("rt-1")}`;
    expect((await post("/api/vendor-service/uploadDocument", {}, session)).status).toBe(200);
    for (const path of [
      "/api/vendor-service/uploadDocument",
      "/api/vendor-service/uploadApplicationDocument",
    ]) {
      const res = await post(path, {}, session);
      expect(res.status).toBe(429);
    }
    expect(gatewayCalls).toBe(1);
    // Reading a file back is not counted here (the gateway limits it per subject).
    expect((await post("/api/vendor-service/getDocumentFile", {}, session)).status).toBe(200);
  });

  it("takes a 10 MB file's body on the two upload routes only, and no more", async () => {
    const session = `${COOKIES.access}=${token("aal2", "s-1")}; ${rt("rt-1")}`;
    const MAX_BASE64 = Math.ceil(10_000_000 / 3) * 4;
    const file = "A".repeat(MAX_BASE64);
    const ok = await post("/api/vendor-service/uploadDocument", { contentBase64: file }, session);
    expect(ok.status).toBe(200);
    const over = "A".repeat(MAX_BASE64 + 64 * 1024 + 1);
    const tooBig = await post("/api/vendor-service/uploadApplicationDocument", over, session);
    expect(tooBig.status).toBe(400);
    expect((await errorOf(tooBig)).code).toBe("VALIDATION_FAILED");
    // Every other route keeps the 16 KiB cap.
    const big = await post("/api/vendor-service/saveSetup", "A".repeat(17 * 1024), session);
    expect(big.status).toBe(400);
    expect(gatewayCalls).toBe(1);
  });

  it("refuses a declared body over the cap without reading it (review M1: cookies are not verified here)", async () => {
    // A made-up AAL2 token passes the Worker's shape check, so the declared length is the guard.
    const session = `${COOKIES.access}=${token("aal2", "forged")}; ${rt("forged")}`;
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });
    const request = new Request(`${ORIGIN}/api/vendor-service/uploadDocument`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "content-length": String(Math.ceil(10_000_000 / 3) * 4 + 64 * 1024 + 1),
        cookie: session,
      },
      body,
      duplex: "half",
    } as RequestInit);
    const res = await worker.fetch(request, env, {});
    expect(res.status).toBe(400);
    expect(request.bodyUsed).toBe(false);
    expect(gatewayCalls).toBe(0);
  });

  it("refuses an upload without a session before reading its body", async () => {
    const res = await post("/api/vendor-service/uploadDocument", "A".repeat(20 * 1024 * 1024));
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe("SESSION_INVALID");
    expect(gatewayCalls).toBe(0);
  });

  it("counts sign-in per account under a hash, never the address", async () => {
    env.VP_AUTH_ACCOUNT_LIMIT = new Limiter(1);
    const body = { email: "Owner@Example.com ", password: "pw", turnstileToken: "t" };
    await post("/auth/sign-in", body);
    const res = await post("/auth/sign-in", { ...body, email: "owner@example.com" });
    expect(res.status).toBe(429);
    const keys = env.VP_AUTH_ACCOUNT_LIMIT.keys;
    expect(keys[0]).toMatch(/^account\|[0-9a-f]{64}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys.join()).not.toContain("example");
  });

  it("fails closed when a limiter binding is missing", async () => {
    Reflect.deleteProperty(env, "VP_AUTH_IP_LIMIT");
    const res = await post("/auth/sign-in", {
      email: "a@example.com",
      password: "p",
      turnstileToken: "t",
    });
    expect(res.status).toBe(503);
    expect(calls).toEqual([]);
  });

  it("counts each code attempt per pending session, and past the limit ends that session at Supabase", async () => {
    env.VP_AUTH_CODE_LIMIT = new Limiter(1);
    const pendingToken = token("aal1", "11111111-1111-4111-8111-111111111111");
    answers["/factors/"] = () =>
      Response.json({ error_code: "mfa_verification_failed" }, { status: 422 });
    await post("/auth/verify", { code: "123456" }, pendingCookie(pendingToken));
    const res = await post("/auth/verify", { code: "123456" }, pendingCookie(pendingToken));
    expect((await errorOf(res)).code).toBe("TOO_MANY_CODES");
    expect(res.status).toBe(429);
    expect(cleared(res, COOKIES.pending)).toBe(true);
    expect(env.VP_AUTH_CODE_LIMIT.keys[0]).toBe("code|11111111-1111-4111-8111-111111111111");
    expect(calls.at(-1)).toMatchObject({
      path: "/logout?scope=local",
      auth: `Bearer ${pendingToken}`,
    });
  });

  it("after 5 wrong codes on one pending step: logout at Supabase, pending cleared, TOO_MANY_CODES", async () => {
    env.VP_AUTH_CODE_LIMIT = new Limiter(100);
    const pendingToken = token("aal1", "22222222-2222-4222-8222-222222222222");
    answers["/factors/"] = () =>
      Response.json({ error_code: "mfa_verification_failed" }, { status: 422 });
    let cookie = pendingCookie(pendingToken);
    for (let i = 1; i <= 4; i += 1) {
      const res = await post("/auth/verify", { code: "000000" }, cookie);
      expect((await errorOf(res)).code).toBe("CODE_INVALID");
      const next = setTo(res, COOKIES.pending);
      expect(next).toBeDefined();
      cookie = `${COOKIES.pending}=${next ?? ""}`;
    }
    const fifth = await post("/auth/verify", { code: "000000" }, cookie);
    expect((await errorOf(fifth)).code).toBe("TOO_MANY_CODES");
    expect(cleared(fifth, COOKIES.pending)).toBe(true);
    expect(calls.at(-1)?.path).toBe("/logout?scope=local");
  });
});

describe("M1: the refresh path and a gateway 401", () => {
  const sid = "33333333-3333-4333-8333-333333333333";

  it("refreshes an expired access token, rotates both cookies, and sends the new token", async () => {
    const renewed = token("aal2", sid);
    answers["/token?grant_type=refresh_token"] = () =>
      Response.json({ access_token: renewed, refresh_token: "rt-new" });
    const res = await post(
      "/api/vendor-service/getVendor",
      {},
      `${COOKIES.access}=${token("aal2", sid, -10)}; ${rt("rt-old")}`,
    );
    expect(res.status).toBe(200);
    expect(setTo(res, COOKIES.access)).toBe(renewed);
    expect(refreshTokenIn(res)).toBe("rt-new");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ refresh_token: "rt-old" });
    expect(gatewayCalls).toBe(1);
  });

  it("re-checks the AAL after a refresh: an AAL1 token ends the session and is never sent", async () => {
    answers["/token?grant_type=refresh_token"] = () =>
      Response.json({ access_token: token("aal1", sid), refresh_token: "rt-new" });
    const res = await post("/api/vendor-service/getVendor", {}, rt("rt-old"));
    expect(res.status).toBe(401);
    expect(cleared(res, COOKIES.access) && cleared(res, COOKIES.refresh)).toBe(true);
    expect(gatewayCalls).toBe(0);
  });

  it("clears the session when the gateway answers 401", async () => {
    gatewayAnswer = () => Response.json({ error: { code: "SESSION_INVALID" } }, { status: 401 });
    const res = await post(
      "/api/vendor-service/getVendor",
      {},
      `${COOKIES.access}=${token("aal2", sid)}; ${rt("rt")}`,
    );
    expect(res.status).toBe(401);
    expect(cleared(res, COOKIES.access) && cleared(res, COOKIES.refresh)).toBe(true);
  });

  it("L1: a session cookie without its refresh token is no session", async () => {
    const res = await post(
      "/api/vendor-service/getVendor",
      {},
      `${COOKIES.access}=${token("aal2", sid)}`,
    );
    expect(res.status).toBe(401);
    expect(cleared(res, COOKIES.access)).toBe(true);
    expect(gatewayCalls).toBe(0);
  });
});

describe("M2: background polling is not activity", () => {
  const sid = "44444444-4444-4444-8444-444444444444";
  const cookie = `${COOKIES.access}=${token("aal2", sid)}; ${rt("rt")}`;

  it("restarts the 12-hour idle clock on a call the person made", async () => {
    const res = await post("/api/vendor-service/getVendor", {}, cookie);
    expect(refreshTokenIn(res)).toBe("rt");
    expect(refreshMaxAge(res)).toBe(12 * 3_600);
  });

  it("does not restart it for a call marked as background", async () => {
    const res = await post("/api/vendor-service/getVendor", {}, cookie, { "x-vp-background": "1" });
    expect(res.status).toBe(200);
    expect(setTo(res, COOKIES.refresh)).toBeUndefined();
  });

  it("keeps the deadline it had when a background call rotates the refresh token", async () => {
    answers["/token?grant_type=refresh_token"] = () =>
      Response.json({ access_token: token("aal2", sid), refresh_token: "rt-next" });
    const res = await post(
      "/api/vendor-service/getVendor",
      {},
      `${COOKIES.access}=${token("aal2", sid, -10)}; ${rt("rt")}`,
      { "x-vp-background": "1" },
    );
    expect(refreshTokenIn(res)).toBe("rt-next");
    expect(refreshMaxAge(res)).toBeLessThanOrEqual(3_600);
  });

  it("treats a refresh cookie past its idle deadline as no session", async () => {
    const res = await post(
      "/api/vendor-service/getVendor",
      {},
      `${COOKIES.access}=${token("aal2", sid)}; ${COOKIES.refresh}=${String(now() - 5)}.rt`,
    );
    expect(res.status).toBe(401);
    expect(gatewayCalls).toBe(0);
  });
});

describe("L2, L3: signing out", () => {
  it("ends a pending (code step) session at Supabase too ('Use another account')", async () => {
    const pendingToken = token("aal1", "55555555-5555-4555-8555-555555555555");
    const res = await post("/auth/sign-out", {}, pendingCookie(pendingToken));
    expect(calls).toContainEqual(
      expect.objectContaining({ path: "/logout?scope=local", auth: `Bearer ${pendingToken}` }),
    );
    expect(cleared(res, COOKIES.pending)).toBe(true);
  });

  it("ends the AAL1 session when the factor lookup fails after the password", async () => {
    const aal1 = token("aal1", "66666666-6666-4666-8666-666666666666");
    answers["/token?grant_type=password"] = () =>
      Response.json({ access_token: aal1, refresh_token: "rt" });
    answers["/user"] = () => new Response("oops", { status: 500 });
    const res = await post("/auth/sign-in", {
      email: "a@example.com",
      password: "pw",
      turnstileToken: "t",
    });
    expect(res.status).toBe(503);
    expect(calls.at(-1)).toMatchObject({ path: "/logout?scope=local", auth: `Bearer ${aal1}` });
  });

  it("says so when Supabase could not be reached, and still clears this browser", async () => {
    answers["/logout"] = () => new Response("down", { status: 502 });
    const res = await post(
      "/auth/sign-out",
      {},
      `${COOKIES.access}=${token("aal2", "77777777-7777-4777-8777-777777777777")}; ${rt("rt")}`,
    );
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe("UNAVAILABLE");
    expect(cleared(res, COOKIES.access) && cleared(res, COOKIES.refresh)).toBe(true);
  });
});

describe("L4: body size in bytes", () => {
  it("refuses a body over 16 KiB counted in bytes, not characters", async () => {
    // 9,000 two-byte characters: 18,000 bytes, fewer than 16,384 characters.
    const res = await post(
      "/auth/sign-in",
      JSON.stringify({ email: "é".repeat(9_000), password: "p", turnstileToken: "t" }),
    );
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe("VALIDATION_FAILED");
    expect(calls).toEqual([]);
  });
});

describe("L8: errors are logged with their request id and no personal data", () => {
  it("logs the code and the id the page sees", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    answers["/token?grant_type=password"] = () =>
      Response.json({ error_code: "invalid_credentials" }, { status: 400 });
    const res = await post("/auth/sign-in", {
      email: "private@example.com",
      password: "secret-pw",
      turnstileToken: "t",
    });
    const { code, requestId } = await errorOf(res);
    expect(code).toBe("INVALID_CREDENTIALS");
    const logged = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged).toContainEqual(
      expect.objectContaining({ event: "auth_refused", code, requestId, route: "/auth/sign-in" }),
    );
    expect(lines.join()).not.toMatch(/private|secret-pw/);
  });
});

describe("L5 and M3: pages", () => {
  const page = (path: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
    worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: init.method ?? "GET",
        headers: init.headers ?? {},
      }),
      env,
      {},
    );

  it("refuses any method but GET and HEAD on a page", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await page("/en/sign-in", { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    }
  });

  it("bounces a cross-site arrival once through this origin, so Strict cookies are sent", async () => {
    const res = await page("/en", {
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<meta http-equiv="refresh" content="0">');
    expect(html).not.toContain("<script");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("cache-control")).toContain("no-store");
    // Only the one-bounce marker, Lax so even a cross-site reload carries it (no loop).
    expect(res.headers.getSetCookie()).toEqual([
      "__Host-vp-b=1; Path=/; Max-Age=30; HttpOnly; Secure; SameSite=Lax",
    ]);
  });

  it("does not bounce twice, the reload (same-origin), or a visit that has its cookies", async () => {
    const again = await page("/en", {
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        cookie: "__Host-vp-b=1",
      },
    });
    expect(again.status).toBe(303);
    const same = await page("/en", {
      headers: { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" },
    });
    expect(same.status).toBe(303);
    const withSession = await page("/en", {
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        cookie: rt("rt"),
      },
    });
    expect(withSession.status).toBe(200);
    expect(await withSession.text()).toContain("<title>page</title>");
  });
});

describe("the client IP key", () => {
  const keyOf = (ip: string, edge = true) => {
    const request = new Request(ORIGIN, { headers: { "cf-connecting-ip": ip } });
    if (edge) Object.defineProperty(request, "cf", { value: {} });
    return clientIpKey(request);
  };

  it("keys IPv4 by address and IPv6 by its /64, and trusts only Cloudflare's edge", () => {
    expect(keyOf("203.0.113.7")).toBe("ip|203.0.113.7");
    expect(keyOf("::ffff:203.0.113.7")).toBe("ip|203.0.113.7");
    expect(keyOf("2001:db8:0:12::1")).toBe("ip|2001:db8:0:12::/64");
    expect(keyOf("2001:DB8:0:12:aaaa:bbbb:cccc:dddd")).toBe("ip|2001:db8:0:12::/64");
    expect(keyOf("not-an-ip")).toBeUndefined();
    expect(keyOf("203.0.113.7", false)).toBeUndefined();
  });
});
