import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_ROWS_BYTES } from "../src/lib/import-limits";
import {
  type PortalEnv,
  type RateLimit,
  clientIpKey,
  portalWorker,
} from "../src/worker/portal-worker";
import { COOKIES } from "../src/worker/session";
import { MemoryCaps } from "./cap-storage";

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
  VP_CODE_CAP: MemoryCaps;
};

const inner = {
  fetch: (): Promise<Response> =>
    Promise.resolve(
      new Response("<!doctype html><title>page</title>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    ),
};
const worker = portalWorker(inner, {
  buildEnvironment: "local",
  earningsEnabled: true,
  payoutsEnabled: true,
});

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

function post(
  path: string,
  body: unknown,
  cookie?: string,
  extra: Record<string, string> = {},
  to = worker,
) {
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
  return to.fetch(request, env, {});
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
    VP_CODE_CAP: new MemoryCaps(),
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
  vi.useRealTimers();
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

  it("counts the uploads per client IP before reading the body (D-194 M1)", async () => {
    env.VP_AUTH_IP_LIMIT = new Limiter(1);
    const session = `${COOKIES.access}=${token("aal2", "s-1")}; ${rt("rt-1")}`;
    expect((await post("/api/vendor-service/uploadDocument", {}, session)).status).toBe(200);
    for (const path of [
      "/api/vendor-service/uploadDocument",
      "/api/vendor-service/uploadApplicationDocument",
      "/api/catalogue-quotes-service/uploadProductImage",
    ]) {
      const res = await post(path, {}, session);
      expect(res.status).toBe(429);
    }
    expect(gatewayCalls).toBe(1);
    // Reading a file back is not counted here (the gateway limits it per subject).
    expect((await post("/api/vendor-service/getDocumentFile", {}, session)).status).toBe(200);
  });

  it("takes a 10 MB file's body on the upload routes only, and no more", async () => {
    const session = `${COOKIES.access}=${token("aal2", "s-1")}; ${rt("rt-1")}`;
    const MAX_BASE64 = Math.ceil(10_000_000 / 3) * 4;
    const file = "A".repeat(MAX_BASE64);
    const ok = await post("/api/vendor-service/uploadDocument", { contentBase64: file }, session);
    expect(ok.status).toBe(200);
    // A product's photo too (D-210): the same limit as the contract's.
    const photo = "/api/catalogue-quotes-service/uploadProductImage";
    expect((await post(photo, { contentBase64: file }, session)).status).toBe(200);
    const over = "A".repeat(MAX_BASE64 + 64 * 1024 + 1);
    const tooBig = await post("/api/vendor-service/uploadApplicationDocument", over, session);
    expect(tooBig.status).toBe(400);
    expect((await errorOf(tooBig)).code).toBe("VALIDATION_FAILED");
    // Every other route keeps the 16 KiB cap.
    for (const path of [
      "/api/vendor-service/saveSetup",
      "/api/catalogue-quotes-service/upsertProduct",
    ])
      expect((await post(path, "A".repeat(17 * 1024), session)).status).toBe(400);
    expect(gatewayCalls).toBe(2);
  });

  it("takes a call full of an import's rows, and no more", async () => {
    const session = `${COOKIES.access}=${token("aal2", "s-1")}; ${rt("rt-1")}`;
    const rows = "/api/catalogue-quotes-service/addImportRows";
    expect((await post(rows, "A".repeat(MAX_ROWS_BYTES), session)).status).toBe(200);
    expect((await post(rows, "A".repeat(MAX_ROWS_BYTES + 1), session)).status).toBe(400);
    expect(gatewayCalls).toBe(1);
    // The import's other calls are small ones.
    const save = "/api/catalogue-quotes-service/saveImportItem";
    expect((await post(save, "A".repeat(16 * 1024 + 1), session)).status).toBe(400);
  });

  it("does not take a long list's calls from the sign-in's per-IP budget", async () => {
    env.VP_AUTH_IP_LIMIT = new Limiter(0);
    const session = `${COOKIES.access}=${token("aal2", "s-1")}; ${rt("rt-1")}`;
    const of = (method: string) => post(`/api/catalogue-quotes-service/${method}`, {}, session);
    for (const method of [
      ...["startImport", "addImportRows", "getImport", "saveImportItem", "publishImport"],
    ])
      expect((await of(method)).status).toBe(200);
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

describe("statements, payouts and the bank account are the owner's alone", () => {
  const sid = "55555555-5555-4555-8555-555555555555";
  const ROUTES = [
    "/api/wallet-payments-service/getVendorStatement",
    "/api/wallet-payments-service/listVendorPayouts",
  ];
  const BANK = "/api/wallet-payments-service/createConnectOnboardingLink";
  /** Both of the bank page's routes: the link, and where the set-up stands (D-256). */
  const BANK_ROUTES = [BANK, "/api/wallet-payments-service/getPayoutSetup"];
  const as = (vendor_role: unknown, expIn = 3_600) =>
    jwt({
      aal: "aal2",
      exp: now() + expIn,
      session_id: sid,
      app_metadata: { vendor_ids: ["v1"], vendor_role },
    });

  it("lets the owner through to the gateway", async () => {
    for (const path of [...ROUTES, ...BANK_ROUTES]) {
      const res = await post(path, {}, `${COOKIES.access}=${as("owner")}; ${rt("rt")}`);
      expect(res.status, path).toBe(200);
    }
    expect(gatewayCalls).toBe(ROUTES.length + BANK_ROUTES.length);
  });

  it("refuses a manager, staff and an unreadable role before the gateway, and keeps them signed in", async () => {
    for (const path of [...ROUTES, ...BANK_ROUTES]) {
      for (const role of ["manager", "staff", undefined, ["owner"], "Owner"]) {
        const res = await post(path, {}, `${COOKIES.access}=${as(role)}; ${rt("rt")}`);
        expect(res.status, `${path} ${JSON.stringify(role)}`).toBe(403);
        // A code of its own: the page tells this refusal from any other 403.
        expect((await errorOf(res)).code).toBe("OWNER_ONLY");
        expect(cleared(res, COOKIES.access)).toBe(false);
        expect(refreshTokenIn(res)).toBe("rt");
      }
    }
    expect(gatewayCalls).toBe(0);
  });

  it("passes the gateway's own 403 on as it is: it does not mean 'not the owner'", async () => {
    gatewayAnswer = () => Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
    const res = await post(ROUTES[0] ?? "", {}, `${COOKIES.access}=${as("owner")}; ${rt("rt")}`);
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("FORBIDDEN");
  });

  it("passes on that the code is too old for the bank account, and the person stays signed in", async () => {
    gatewayAnswer = () =>
      Response.json({ error: { code: "TWO_FACTOR_REQUIRED" } }, { status: 403 });
    const res = await post(BANK, {}, `${COOKIES.access}=${as("owner")}; ${rt("rt")}`);
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("TWO_FACTOR_REQUIRED");
    expect(cleared(res, COOKIES.access)).toBe(false);
    expect(cleared(res, COOKIES.refresh)).toBe(false);
  });

  it("goes by the renewed token's role, not the expired one's", async () => {
    answers["/token?grant_type=refresh_token"] = () =>
      Response.json({ access_token: as("manager"), refresh_token: "rt-new" });
    const res = await post(
      ROUTES[0] ?? "",
      {},
      `${COOKIES.access}=${as("owner", -10)}; ${rt("rt")}`,
    );
    expect(res.status).toBe(403);
    expect(refreshTokenIn(res)).toBe("rt-new");
    expect(gatewayCalls).toBe(0);
  });

  it("leaves every other route to the gateway's own role check", async () => {
    const res = await post(
      "/api/wallet-payments-service/getVendorEarnings",
      {},
      `${COOKIES.access}=${as("manager")}; ${rt("rt")}`,
    );
    expect(res.status).toBe(200);
    expect(gatewayCalls).toBe(1);
  });

  it("tells the page whether the person is the owner, by the token it just sent", async () => {
    // Only the Worker says so, whatever the gateway's answer carries.
    gatewayAnswer = () => Response.json({ ok: true }, { headers: { "x-vp-owner": "1" } });
    const read = async (access: string) =>
      (
        await post("/api/vendor-service/getVendor", {}, `${COOKIES.access}=${access}; ${rt("rt")}`)
      ).headers.get("x-vp-owner");
    expect(await read(as("owner"))).toBe("1");
    for (const role of ["manager", "staff", undefined, ["owner"], "Owner"]) {
      expect(await read(as(role)), JSON.stringify(role)).toBeNull();
    }
    answers["/token?grant_type=refresh_token"] = () =>
      Response.json({ access_token: as("manager"), refresh_token: "rt-new" });
    expect(await read(as("owner", -10))).toBeNull();
  });

  it("with the page's flag off, answers neither the page nor its two routes, whoever asks", async () => {
    const cookie = `${COOKIES.access}=${as("owner")}; ${rt("rt")}`;
    const page = (path: string, to: typeof worker, signedIn = true) =>
      to.fetch(new Request(`${ORIGIN}${path}`, { headers: signedIn ? { cookie } : {} }), env, {});
    // Anything but a build made with the flag on is off.
    for (const earningsEnabled of [false, undefined, "true"]) {
      const off = portalWorker(inner, {
        ...{ buildEnvironment: "local", earningsEnabled },
        payoutsEnabled: true,
      });
      for (const path of ROUTES) {
        const res = await post(path, {}, cookie, {}, off);
        expect(res.status, path).toBe(404);
        expect((await errorOf(res)).code).toBe("NOT_FOUND");
      }
      expect(gatewayCalls).toBe(0);
      for (const path of ["/en/earnings", "/en/earnings/"]) {
        const res = await page(path, off);
        expect([res.status, res.headers.get("location")], path).toEqual([303, "/en"]);
      }
      expect((await page("/fr/earnings", off)).headers.get("location")).toBe("/fr");
      expect((await page("/fr/earnings", off, false)).headers.get("location")).toBe("/fr/sign-in");
      // Home and its week's figures are not this flag's.
      expect((await page("/en", off)).status).toBe(200);
      const week = "/api/wallet-payments-service/getVendorEarnings";
      expect((await post(week, {}, cookie, {}, off)).status).toBe(200);
      gatewayCalls = 0;
    }
    expect((await page("/en/earnings", worker)).status).toBe(200);
  });

  it("with the bank page's flag off, answers neither the page nor its two routes, whoever asks", async () => {
    const cookie = `${COOKIES.access}=${as("owner")}; ${rt("rt")}`;
    const page = (path: string, to: typeof worker) =>
      to.fetch(new Request(`${ORIGIN}${path}`, { headers: { cookie } }), env, {});
    for (const payoutsEnabled of [false, undefined, "true"]) {
      const off = portalWorker(inner, {
        ...{ buildEnvironment: "local", earningsEnabled: true },
        payoutsEnabled,
      });
      for (const path of BANK_ROUTES) {
        const res = await post(path, {}, cookie, {}, off);
        expect(res.status, path).toBe(404);
        expect((await errorOf(res)).code).toBe("NOT_FOUND");
      }
      expect(gatewayCalls).toBe(0);
      const moved = await page("/fr/settings/payouts?done=1", off);
      expect([moved.status, moved.headers.get("location")]).toEqual([303, "/fr"]);
      // Stripe's way back is no address of ours then: Next.js's own "not found".
      expect((await page("/settings/payouts?done=1", off)).headers.get("location")).toBeNull();
      // Earnings and step 4 are not this flag's.
      for (const path of ["/en/earnings", "/en/setup/payouts"]) {
        expect((await page(path, off)).status, path).toBe(200);
      }
    }
    expect((await page("/en/settings/payouts", worker)).status).toBe(200);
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

  it("brings a person back from Stripe signed in: to their language, then through the bounce", async () => {
    const headers = {
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      // What a cross-site arrival carries: the language's cookie is Lax, the session's Strict.
      cookie: "__Host-vp-lang=fr",
    };
    const back = await page("/settings/payouts?done=1", { headers });
    expect(back.headers.get("location")).toBe("/fr/settings/payouts?done=1");
    const bounced = await page("/fr/settings/payouts?done=1", { headers });
    expect(bounced.status).toBe(200);
    // The same address again, with its query: a refresh with no address of its own.
    expect(await bounced.text()).toContain('<meta http-equiv="refresh" content="0">');
  });

  it("bounces the next arrival too, once the last one came through with its session", async () => {
    const marker = "__Host-vp-b";
    const reload = (cookie: string) =>
      page("/en/settings/payouts?done=1", {
        headers: { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", cookie },
      });
    // The reload has the session: the marker did its work and goes, so that a second trip to
    // Stripe within its half minute does not end on the sign-in page.
    const through = await reload(`${marker}=1; ${rt("rt")}`);
    expect(through.status).toBe(200);
    expect(cleared(through, marker)).toBe(true);
    expect(through.headers.getSetCookie()).toHaveLength(1);
    // Without a session it stays (no loop), and nobody else is sent one.
    expect((await reload(`${marker}=1`)).headers.getSetCookie()).toEqual([]);
    expect((await reload(rt("rt"))).headers.getSetCookie()).toEqual([]);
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

/**
 * Sign-up (D-023, D-203): the account, the emailed code, the authenticator. Supabase Auth is
 * scripted as above; the same paths run on the real Supabase Auth in e2e-real/sign-up.spec.ts.
 */
const PASSWORD = "a-long-made-up-password";
const signUpBody = { email: "new@example.com", password: PASSWORD, turnstileToken: "t" };
const confirmBody = { email: "new@example.com", password: PASSWORD, code: "123456" };
const AUTH_ROUTES = [
  "/auth/sign-up",
  "/auth/sign-up/confirm",
  "/auth/sign-up/resend",
  "/auth/enrol/start",
  "/auth/enrol/verify",
];

function enrolCookie(a: string, f = "", n?: number): string {
  const value = Buffer.from(
    JSON.stringify({ a, r: "rt-enrol", f, ...(n === undefined ? {} : { n }) }),
  ).toString("base64url");
  return `${COOKIES.enrol}=${value}`;
}
const unpack = (value: string | undefined) =>
  JSON.parse(Buffer.from(value ?? "", "base64url").toString()) as Record<string, unknown>;
const supabaseCalls = () => calls.map((c) => c.path);
const codeOf = async (r: Response) => (await errorOf(r)).code;

describe("sign-up: creating the account (D-023)", () => {
  it("sends the email and Turnstile token to Supabase, never the typed password, and goes on to the code", async () => {
    answers["/signup"] = () => Response.json({ id: "u1", email: "new@example.com" });
    const res = await post("/auth/sign-up", signUpBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ next: "code" });
    expect(setCookies(res)).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe("/signup");
    const sent = JSON.parse(calls[0]?.body ?? "{}") as Record<string, unknown>;
    expect(sent).toEqual({
      email: "new@example.com",
      password: expect.any(String) as string,
      gotrue_meta_security: { captcha_token: "t" },
    });
    // Supabase keeps the first password given for an unconfirmed address: it is one nobody
    // knows, new each time, so no one who signs an address up first holds its password (D-203).
    const first = String(sent["password"]);
    expect(first).not.toBe(PASSWORD);
    expect(first.length).toBeGreaterThanOrEqual(40);
    expect(new TextEncoder().encode(first).length).toBeLessThanOrEqual(72);
    await post("/auth/sign-up", { ...signUpBody, email: "other@example.com" });
    expect((JSON.parse(calls[1]?.body ?? "{}") as { password: string }).password).not.toBe(first);
  });

  it("answers the same for an address that already has an account (no enumeration)", async () => {
    answers["/signup"] = () => Response.json({ id: "u1", email: "new@example.com" });
    const fresh = await post("/auth/sign-up", signUpBody);
    const seen = [fresh.status, await fresh.text(), setCookies(fresh)];
    for (const existing of [
      // Supabase's own answer with "Confirm email" on: a made-up user, no email sent.
      () => Response.json({ id: "made-up", email: "new@example.com", identities: [] }),
      // Its answer were "Confirm email" ever off: still not told apart here.
      () => Response.json({ error_code: "user_already_exists" }, { status: 422 }),
      // A sign-up waiting on its code, asked again within Supabase's minute.
      () => Response.json({ error_code: "over_email_send_rate_limit" }, { status: 429 }),
    ]) {
      answers["/signup"] = existing;
      const res = await post("/auth/sign-up", signUpBody);
      expect([res.status, await res.text(), setCookies(res)]).toEqual(seen);
    }
  });

  it("refuses a missing field, a malformed email and a short password before Supabase", async () => {
    const cases: [object, string][] = [
      [{ email: "new@example.com", password: PASSWORD }, "VALIDATION_FAILED"],
      [{ ...signUpBody, email: "not-an-email" }, "EMAIL_INVALID"],
      [{ ...signUpBody, password: "11-chars-xx" }, "WEAK_PASSWORD"],
    ];
    for (const [body, code] of cases) {
      const res = await post("/auth/sign-up", body);
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }
    expect(calls).toEqual([]);
  });

  it("a send that failed answers as a send that worked: only a new address can fail one (no enumeration)", async () => {
    env.VP_AUTH_CODE_LIMIT = new Limiter(100);
    // The mailer down, or Supabase's built-in mailer refusing an address outside the team: an
    // address with an account never meets these, so they must not show.
    for (const [status, error_code] of [
      [500, "unexpected_failure"],
      [400, "email_address_not_authorized"],
    ] as const) {
      answers["/signup"] = () => Response.json({ error_code }, { status });
      const res = await post("/auth/sign-up", {
        ...signUpBody,
        email: `${error_code}@example.com`,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ next: "code" });
      answers["/resend"] = () => Response.json({ error_code }, { status });
      const again = await post("/auth/sign-up/resend", {
        email: `${error_code}@example.com`,
        turnstileToken: "t",
      });
      expect(again.status).toBe(200);
    }
  });

  it("maps the refusals that do not depend on the address: Turnstile, its shape, a rate limit, sign-ups off", async () => {
    const cases: [number, string, string, number][] = [
      [400, "captcha_failed", "CAPTCHA_FAILED", 400],
      [400, "email_address_invalid", "EMAIL_INVALID", 400],
      [429, "over_request_rate_limit", "RATE_LIMITED", 429],
      [422, "signup_disabled", "UNAVAILABLE", 503],
      [422, "email_provider_disabled", "UNAVAILABLE", 503],
      // The password sent is ours: Supabase refusing it is a set-up fault, not the person's.
      [422, "weak_password", "UNAVAILABLE", 503],
    ];
    env.VP_AUTH_CODE_LIMIT = new Limiter(100);
    for (const [status, error_code, code, answered] of cases) {
      answers["/signup"] = () => Response.json({ error_code }, { status });
      const res = await post("/auth/sign-up", {
        ...signUpBody,
        email: `${error_code}@example.com`,
      });
      expect(res.status).toBe(answered);
      expect(await codeOf(res)).toBe(code);
    }
  });

  it("never takes a session from sign-up: were 'Confirm email' off, it ends it and refuses", async () => {
    const aal1 = token("aal1", "a1111111-1111-4111-8111-111111111111");
    answers["/signup"] = () => Response.json({ access_token: aal1, refresh_token: "rt" });
    const res = await post("/auth/sign-up", signUpBody);
    expect(res.status).toBe(503);
    expect(setCookies(res)).toEqual([]);
    expect(calls.at(-1)).toMatchObject({ path: "/logout?scope=local", auth: `Bearer ${aal1}` });
  });

  it("counts sign-up per IP, per email (a hash) and per IP for emails sent", async () => {
    await post("/auth/sign-up", { ...signUpBody, email: " New@Example.com" });
    expect(env.VP_AUTH_IP_LIMIT.keys).toEqual(["ip|203.0.113.7"]);
    expect(env.VP_AUTH_ACCOUNT_LIMIT.keys[0]).toMatch(/^account\|[0-9a-f]{64}$/);
    expect(env.VP_AUTH_CODE_LIMIT.keys).toEqual(["send|ip|203.0.113.7"]);
    env.VP_AUTH_ACCOUNT_LIMIT = new Limiter(0);
    const before = calls.length;
    const byEmail = await post("/auth/sign-up", signUpBody);
    expect(byEmail.status).toBe(429);
    env.VP_AUTH_ACCOUNT_LIMIT = new Limiter(10);
    env.VP_AUTH_CODE_LIMIT = new Limiter(0);
    const bySends = await post("/auth/sign-up", signUpBody);
    expect(bySends.status).toBe(429);
    expect(await codeOf(bySends)).toBe("RATE_LIMITED");
    expect(calls.length).toBe(before);
  });

  it("fails closed without the email or the send limiter", async () => {
    for (const name of ["VP_AUTH_ACCOUNT_LIMIT", "VP_AUTH_CODE_LIMIT"] as const) {
      const saved = env[name];
      Reflect.deleteProperty(env, name);
      for (const [path, body] of [
        ["/auth/sign-up", signUpBody],
        ["/auth/sign-up/resend", signUpBody],
        ["/auth/sign-up/confirm", confirmBody],
      ] as const) {
        expect((await post(path, body)).status, `${name} ${path}`).toBe(503);
      }
      env[name] = saved;
    }
    expect(calls).toEqual([]);
  });

  it("refuses a cross-site POST and any GET on every sign-up route", async () => {
    for (const path of AUTH_ROUTES) {
      const evil = await worker.fetch(
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: { origin: "https://evil.example", "content-type": "application/json" },
          body: JSON.stringify(signUpBody),
        }),
        env,
        {},
      );
      expect(evil.status, path).toBe(403);
      const get = await worker.fetch(new Request(`${ORIGIN}${path}`), env, {});
      expect(get.status, path).toBe(405);
    }
    expect(calls).toEqual([]);
  });
});

describe("sign-up: the emailed code", () => {
  const aal1 = token("aal1", "b1111111-1111-4111-8111-111111111111");

  it("a right code sets the password this person typed, then opens the authenticator step only", async () => {
    answers["/verify"] = () => Response.json({ access_token: aal1, refresh_token: "rt-1" });
    answers["/user"] = () => Response.json({ id: "u1" });
    const res = await post("/auth/sign-up/confirm", { ...confirmBody, email: " New@Example.com " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ next: "enrol" });
    expect(calls.map((c) => [c.path, c.auth])).toEqual([
      ["/verify", null],
      // An address someone else signed up first keeps THEIR password until this call (D-203).
      ["/user", `Bearer ${aal1}`],
    ]);
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      type: "signup",
      email: "new@example.com",
      token: "123456",
    });
    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({ password: PASSWORD });
    // AAL1 never becomes a session: only the enrol cookie, HttpOnly, 15 minutes.
    expect(setTo(res, COOKIES.access)).toBeUndefined();
    expect(setTo(res, COOKIES.refresh)).toBeUndefined();
    const cookie = setCookies(res).find((c) => c.startsWith(`${COOKIES.enrol}=`)) ?? "";
    expect(cookie).toContain("HttpOnly; Secure; SameSite=Strict");
    expect(cookie).toContain("Max-Age=900");
    expect(unpack(setTo(res, COOKIES.enrol))).toEqual({ a: aal1, r: "rt-1", f: "" });
  });

  it("a password that could not be set is tried again, then kept for a retry: the proven session waits, closed", async () => {
    answers["/verify"] = () => Response.json({ access_token: aal1, refresh_token: "rt-1" });
    answers["/user"] = () => new Response("down", { status: 500 });
    const res = await post("/auth/sign-up/confirm", confirmBody);
    expect(res.status).toBe(503);
    expect(await codeOf(res)).toBe("PASSWORD_NOT_SET");
    expect(supabaseCalls()).toEqual(["/verify", "/user", "/user"]);
    const kept = setTo(res, COOKIES.enrol);
    expect(unpack(kept)).toMatchObject({ a: aal1, r: "rt-1", f: "" });
    expect(typeof unpack(kept)["w"]).toBe("string");
    const cookie = `${COOKIES.enrol}=${kept ?? ""}`;

    // Closed until the password is set: no authenticator on a password nobody knows.
    calls.length = 0;
    expect((await post("/auth/enrol/start", {}, cookie)).status).toBe(401);
    expect(calls).toEqual([]);

    // The same person again (the code is spent): no second /verify, the password is set.
    answers["/user"] = () => Response.json({ id: "u1" });
    const again = await post("/auth/sign-up/confirm", confirmBody, cookie);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ next: "enrol" });
    expect(calls.map((c) => [c.path, c.auth])).toEqual([["/user", `Bearer ${aal1}`]]);
    expect(unpack(setTo(again, COOKIES.enrol))).toEqual({ a: aal1, r: "rt-1", f: "" });
  });

  it("a waiting session is used only for its own address", async () => {
    answers["/verify"] = () => Response.json({ access_token: aal1, refresh_token: "rt-1" });
    answers["/user"] = () => new Response("down", { status: 500 });
    const first = await post("/auth/sign-up/confirm", confirmBody);
    const cookie = `${COOKIES.enrol}=${setTo(first, COOKIES.enrol) ?? ""}`;
    calls.length = 0;
    answers["/verify"] = () => Response.json({ error_code: "otp_expired" }, { status: 403 });
    const other = await post(
      "/auth/sign-up/confirm",
      { ...confirmBody, email: "someone-else@example.com" },
      cookie,
    );
    expect(await codeOf(other)).toBe("CODE_INVALID");
    expect(supabaseCalls()).toEqual(["/verify"]);
  });

  it("a password Supabase refuses after the code keeps the session for another password", async () => {
    answers["/verify"] = () => Response.json({ access_token: aal1, refresh_token: "rt-1" });
    answers["/user"] = () => Response.json({ error_code: "weak_password" }, { status: 422 });
    const res = await post("/auth/sign-up/confirm", confirmBody);
    expect(res.status).toBe(400);
    expect(await codeOf(res)).toBe("WEAK_PASSWORD");
    expect(typeof unpack(setTo(res, COOKIES.enrol))["w"]).toBe("string");
    expect(supabaseCalls()).toEqual(["/verify", "/user"]);
  });

  it("refuses a password longer than Supabase keeps (72 bytes) before the code is spent", async () => {
    for (const password of ["x".repeat(73), "é".repeat(37)]) {
      const res = await post("/auth/sign-up/confirm", { ...confirmBody, password });
      expect(await codeOf(res)).toBe("WEAK_PASSWORD");
    }
    expect(calls).toEqual([]);
  });

  it("takes 'the same password' as done", async () => {
    answers["/verify"] = () => Response.json({ access_token: aal1, refresh_token: "rt-1" });
    answers["/user"] = () => Response.json({ error_code: "same_password" }, { status: 422 });
    const res = await post("/auth/sign-up/confirm", confirmBody);
    expect(res.status).toBe(200);
    expect(setTo(res, COOKIES.enrol)).toBeDefined();
  });

  it("ends it when Supabase no longer knows the new session", async () => {
    answers["/verify"] = () => Response.json({ access_token: aal1, refresh_token: "rt-1" });
    answers["/user"] = () => Response.json({ error_code: "session_not_found" }, { status: 403 });
    const res = await post("/auth/sign-up/confirm", confirmBody);
    expect(res.status).toBe(503);
    expect(cleared(res, COOKIES.enrol)).toBe(true);
  });

  it("a wrong or stale code says only that, whoever the address belongs to", async () => {
    answers["/verify"] = () => Response.json({ error_code: "otp_expired" }, { status: 403 });
    const res = await post("/auth/sign-up/confirm", confirmBody);
    expect(res.status).toBe(400);
    expect(await codeOf(res)).toBe("CODE_INVALID");
    expect(setCookies(res)).toEqual([]);
    expect(supabaseCalls()).toEqual(["/verify"]);
  });

  it("checks the shape of the code and the password before spending the code", async () => {
    const badCode = await post("/auth/sign-up/confirm", { ...confirmBody, code: "12345" });
    expect(await codeOf(badCode)).toBe("CODE_INVALID");
    const badPassword = await post("/auth/sign-up/confirm", { ...confirmBody, password: "short" });
    expect(await codeOf(badPassword)).toBe("WEAK_PASSWORD");
    expect(calls).toEqual([]);
  });

  it("counts code tries per email, and refuses past the limit before Supabase", async () => {
    env.VP_AUTH_CODE_LIMIT = new Limiter(1);
    answers["/verify"] = () => Response.json({ error_code: "otp_expired" }, { status: 403 });
    await post("/auth/sign-up/confirm", confirmBody);
    const res = await post("/auth/sign-up/confirm", { ...confirmBody, email: "NEW@example.com" });
    expect(res.status).toBe(429);
    expect(env.VP_AUTH_CODE_LIMIT.keys[0]).toMatch(/^signup-code\|account\|[0-9a-f]{64}$/);
    expect(env.VP_AUTH_CODE_LIMIT.keys[1]).toBe(env.VP_AUTH_CODE_LIMIT.keys[0]);
    expect(supabaseCalls()).toEqual(["/verify"]);
  });

  it("sends a new code with a Turnstile token, and answers the same for any address", async () => {
    const body = { email: "new@example.com", turnstileToken: "t" };
    // Supabase's answer for an address waiting on a code and for one it has never seen.
    answers["/resend"] = () => Response.json({});
    const first = await post("/auth/sign-up/resend", body);
    expect(first.status).toBe(200);
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      type: "signup",
      email: "new@example.com",
      gotrue_meta_security: { captcha_token: "t" },
    });
    answers["/resend"] = () =>
      Response.json({ error_code: "over_email_send_rate_limit" }, { status: 429 });
    const second = await post("/auth/sign-up/resend", body);
    expect([second.status, await second.text()]).toEqual([first.status, await first.text()]);
    answers["/resend"] = () => Response.json({ error_code: "captcha_failed" }, { status: 400 });
    expect(await codeOf(await post("/auth/sign-up/resend", body))).toBe("CAPTCHA_FAILED");
    expect(env.VP_AUTH_CODE_LIMIT.keys).toEqual(Array(3).fill("send|ip|203.0.113.7"));
  });
});

describe("sign-up: the authenticator app", () => {
  const sid = "c1111111-1111-4111-8111-111111111111";
  const aal1 = token("aal1", sid);
  const enrolled = {
    id: "factor-new",
    type: "totp",
    totp: {
      qr_code:
        '<svg width="21" height="21"><rect x="3" y="3" width="3" height="3" style="fill:black" /></svg>',
      secret: "JBSWY3DPEHPK3PXP",
      uri: "otpauth://totp/x",
    },
  };

  it("start needs the enrol cookie", async () => {
    const res = await post("/auth/enrol/start", {});
    expect(res.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("start drops a half-made factor, makes a new one and gives the page its key and QR code", async () => {
    answers["/user"] = () =>
      Response.json({
        factors: [
          { id: "old-1", factor_type: "totp", status: "unverified" },
          { id: "phone", factor_type: "phone", status: "unverified" },
        ],
      });
    answers["/factors/old-1"] = () => Response.json({ id: "old-1" });
    answers["/factors"] = () => Response.json(enrolled);
    const res = await post("/auth/enrol/start", {}, enrolCookie(aal1));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.json()).toEqual({
      secret: "JBSWY3DPEHPK3PXP",
      uri: "otpauth://totp/x",
      qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21" shape-rendering="crispEdges"><path d="M3 3h3v3h-3z"/></svg>',
    });
    expect(supabaseCalls()).toEqual(["/user", "/factors/old-1", "/factors"]);
    expect(JSON.parse(calls[2]?.body ?? "{}")).toEqual({ factor_type: "totp", issuer: "Hey Dovo" });
    expect(calls.every((c) => c.auth === `Bearer ${aal1}`)).toBe(true);
    expect(unpack(setTo(res, COOKIES.enrol))).toEqual({ a: aal1, r: "rt-enrol", f: "factor-new" });
  });

  it("start refuses an account that already has an authenticator, and ends that session", async () => {
    answers["/user"] = () =>
      Response.json({ factors: [{ id: "v", factor_type: "totp", status: "verified" }] });
    const res = await post("/auth/enrol/start", {}, enrolCookie(aal1));
    expect(res.status).toBe(401);
    expect(await codeOf(res)).toBe("SESSION_INVALID");
    expect(cleared(res, COOKIES.enrol)).toBe(true);
    expect(supabaseCalls()).toEqual(["/user", "/logout?scope=local"]);
  });

  it("start refuses a session whose account has a store (only sign-in decides who may set one up)", async () => {
    const store = jwt({
      aal: "aal1",
      exp: now() + 3_600,
      session_id: sid,
      app_metadata: { vendor_ids: ["v1"], vendor_role: "owner" },
    });
    const res = await post("/auth/enrol/start", {}, enrolCookie(store));
    expect(res.status).toBe(401);
    expect(cleared(res, COOKIES.enrol)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("verify needs a started enrolment", async () => {
    const res = await post("/auth/enrol/verify", { code: "123456" }, enrolCookie(aal1));
    expect(res.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("a right code makes the AAL2 session; the enrol cookie is gone", async () => {
    const aal2 = token("aal2", sid);
    answers["/factors/factor-new/challenge"] = () => Response.json({ id: "ch" });
    answers["/factors/factor-new/verify"] = () =>
      Response.json({ access_token: aal2, refresh_token: "rt-2" });
    const res = await post(
      "/auth/enrol/verify",
      { code: "123456" },
      enrolCookie(aal1, "factor-new"),
    );
    expect(res.status).toBe(200);
    expect(setTo(res, COOKIES.access)).toBe(aal2);
    expect(refreshTokenIn(res)).toBe("rt-2");
    expect(setTo(res, COOKIES.seen)).toBe("1");
    expect(cleared(res, COOKIES.enrol)).toBe(true);
    expect(env.VP_AUTH_CODE_LIMIT.keys).toEqual([`code|${sid}`]);
  });

  it("an answer that is not AAL2 opens nothing", async () => {
    answers["/factors/factor-new/challenge"] = () => Response.json({ id: "ch" });
    answers["/factors/factor-new/verify"] = () =>
      Response.json({ access_token: aal1, refresh_token: "rt-2" });
    const res = await post(
      "/auth/enrol/verify",
      { code: "123456" },
      enrolCookie(aal1, "factor-new"),
    );
    expect(await codeOf(res)).toBe("TWO_FACTOR_REQUIRED");
    expect(setTo(res, COOKIES.access)).toBeUndefined();
  });

  it("counts wrong codes in the enrol cookie; the fifth ends the session at Supabase", async () => {
    answers["/factors/"] = () =>
      Response.json({ error_code: "mfa_verification_failed" }, { status: 422 });
    const wrong = await post("/auth/enrol/verify", { code: "000000" }, enrolCookie(aal1, "f1"));
    expect(await codeOf(wrong)).toBe("CODE_INVALID");
    expect(unpack(setTo(wrong, COOKIES.enrol))["n"]).toBe(1);
    const fifth = await post("/auth/enrol/verify", { code: "000000" }, enrolCookie(aal1, "f1", 4));
    expect(await codeOf(fifth)).toBe("TOO_MANY_CODES");
    expect(cleared(fifth, COOKIES.enrol)).toBe(true);
    expect(calls.at(-1)?.path).toBe("/logout?scope=local");
  });

  it("signing out ends an enrolment's session at Supabase too", async () => {
    const res = await post("/auth/sign-out", {}, enrolCookie(aal1));
    expect(calls).toContainEqual(
      expect.objectContaining({ path: "/logout?scope=local", auth: `Bearer ${aal1}` }),
    );
    expect(cleared(res, COOKIES.enrol)).toBe(true);
  });
});

describe("sign-in without an authenticator", () => {
  const signIn = { email: "a@example.com", password: "pw", turnstileToken: "t" };

  it("a new account with no store goes on to set one up (sign-up left half-way)", async () => {
    const aal1 = token("aal1", "d1111111-1111-4111-8111-111111111111");
    answers["/token?grant_type=password"] = () =>
      Response.json({ access_token: aal1, refresh_token: "rt" });
    answers["/user"] = () => Response.json({ factors: [] });
    const res = await post("/auth/sign-in", signIn);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ next: "enrol" });
    expect(unpack(setTo(res, COOKIES.enrol))).toEqual({ a: aal1, r: "rt", f: "" });
    expect(setTo(res, COOKIES.access)).toBeUndefined();
    expect(supabaseCalls()).not.toContain("/logout?scope=local");
  });

  it("an account that has a store is refused as before: its authenticator is reset by support only", async () => {
    const stores = [
      { vendor_ids: ["v1"], vendor_role: "owner" },
      { vendor_role: "staff" },
      { vendor_ids: ["v1"] },
    ];
    for (const [i, app_metadata] of stores.entries()) {
      const aal1 = jwt({ aal: "aal1", exp: now() + 3_600, session_id: "s", app_metadata });
      answers["/token?grant_type=password"] = () =>
        Response.json({ access_token: aal1, refresh_token: "rt" });
      answers["/user"] = () => Response.json({ factors: [] });
      const res = await post("/auth/sign-in", {
        ...signIn,
        email: `store-${String(i)}@example.com`,
      });
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe("TWO_FACTOR_REQUIRED");
      expect(setTo(res, COOKIES.enrol)).toBeUndefined();
      expect(calls.at(-1)).toMatchObject({ path: "/logout?scope=local", auth: `Bearer ${aal1}` });
    }
  });

  it("a token it cannot read is refused the same way", async () => {
    answers["/token?grant_type=password"] = () =>
      Response.json({ access_token: "not-a-jwt", refresh_token: "rt" });
    answers["/user"] = () => Response.json({ factors: [] });
    const res = await post("/auth/sign-in", signIn);
    expect(await codeOf(res)).toBe("TWO_FACTOR_REQUIRED");
  });
});

describe("sign-up: pages", () => {
  const get = (path: string, cookie?: string) =>
    worker.fetch(
      new Request(`${ORIGIN}${path}`, { headers: cookie === undefined ? {} : { cookie } }),
      env,
      {},
    );

  it("shows sign-up to a signed-out visit and sends a signed-in one home", async () => {
    expect((await get("/fr/sign-up")).status).toBe(200);
    const res = await get("/fr/sign-up", rt("rt"));
    expect([res.status, res.headers.get("location")]).toEqual([303, "/fr"]);
  });

  it("shows the authenticator step only after the email code (or the password)", async () => {
    const res = await get("/en/sign-up/authenticator");
    expect([res.status, res.headers.get("location")]).toEqual([303, "/en/sign-in"]);
    const aal1 = token("aal1", "e1111111-1111-4111-8111-111111111111");
    expect((await get("/en/sign-up/authenticator", enrolCookie(aal1))).status).toBe(200);
  });
});

/**
 * A fresh code without signing out (D-249): `/auth/refresh` gives the page's session new tokens and
 * says when its newest code was accepted; `/auth/step-up` takes another code from the person's
 * authenticator on that same session. That Supabase then dates the code anew, and the gateway reads
 * it so, is proven on the real ones in e2e-real/step-up.spec.ts.
 */
describe("a fresh code on a session that is already two-step (D-249)", () => {
  const sid = "88888888-8888-4888-8888-888888888888";
  const FACTOR = "99999999-9999-4999-8999-999999999999";
  /** A session token whose codes were accepted at these times (epoch seconds, Supabase's clock). */
  const session = (
    totpAt: number[],
    { aal = "aal2", expIn = 3_600, id = sid }: { aal?: string; expIn?: number; id?: unknown } = {},
  ) =>
    jwt({
      aal,
      exp: now() + expIn,
      session_id: id,
      amr: [
        { method: "password", timestamp: 1_000 },
        ...totpAt.map((timestamp) => ({ method: "totp", timestamp })),
      ],
    });
  const old = session([2_000]);
  const signedIn = `${COOKIES.access}=${old}; ${rt("rt-old")}`;
  const supabaseTakes = (access = session([9_000])) => {
    answers["/user"] = () =>
      Response.json({ factors: [{ id: FACTOR, factor_type: "totp", status: "verified" }] });
    answers[`/factors/${FACTOR}/challenge`] = () => Response.json({ id: "challenge-1" });
    answers[`/factors/${FACTOR}/verify`] = () =>
      Response.json({ access_token: access, refresh_token: "rt-new" });
  };
  const renewsTo = (access: string) => {
    answers["/token?grant_type=refresh_token"] = () =>
      Response.json({ access_token: access, refresh_token: "rt-new" });
  };
  const refusedBySupabase = (error_code: string, status: number) => () =>
    Response.json({ error_code }, { status });

  describe("POST /auth/step-up", () => {
    it("checks the code with the person's own authenticator and replaces both cookies together", async () => {
      const access = session([9_000]);
      supabaseTakes(access);
      const res = await post("/auth/step-up", { code: "123456" }, signedIn);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(setTo(res, COOKIES.access)).toBe(access);
      expect(refreshTokenIn(res)).toBe("rt-new");
      expect(refreshMaxAge(res)).toBe(12 * 3_600);
      expect(setCookies(res)).toHaveLength(2);
      // One rotation of the refresh token at most: the code alone, never a refresh as well. With
      // two, a lost answer would leave this browser two tokens behind, and that ends the session.
      expect(supabaseCalls()).toEqual([
        "/user",
        `/factors/${FACTOR}/challenge`,
        `/factors/${FACTOR}/verify`,
      ]);
      expect(calls.every((c) => c.auth === `Bearer ${old}`)).toBe(true);
      expect(JSON.parse(calls[2]?.body ?? "{}")).toEqual({
        challenge_id: "challenge-1",
        code: "123456",
      });
    });

    it("takes the factor from Supabase, never from the page", async () => {
      supabaseTakes();
      const body = { code: "123456", factorId: "someone-elses", factor_id: "someone-elses" };
      expect((await post("/auth/step-up", body, signedIn)).status).toBe(200);
      expect(JSON.stringify(calls)).not.toContain("someone-elses");
    });

    it("needs a live two-step session, and asks Supabase nothing without one", async () => {
      supabaseTakes();
      const over = `${COOKIES.refresh}=${String(now() - 5)}.rt`;
      const cases: Record<string, string | undefined> = {
        "no cookies": undefined,
        "no access token": rt("rt-old"),
        "no refresh token": `${COOKIES.access}=${old}`,
        "12 idle hours past": `${COOKIES.access}=${old}; ${over}`,
        "password only": `${COOKIES.access}=${session([], { aal: "aal1" })}; ${rt("rt-old")}`,
        "about to expire": `${COOKIES.access}=${session([2_000], { expIn: 30 })}; ${rt("rt-old")}`,
        "no session id": `${COOKIES.access}=${session([2_000], { id: null })}; ${rt("rt-old")}`,
        unreadable: `${COOKIES.access}=garbage; ${rt("rt-old")}`,
        "the sign-in's code step": pendingCookie(session([], { aal: "aal1" })),
      };
      for (const [why, cookie] of Object.entries(cases)) {
        const res = await post("/auth/step-up", { code: "123456" }, cookie);
        expect(res.status, why).toBe(401);
        expect(await codeOf(res), why).toBe("SESSION_INVALID");
        expect(setCookies(res), why).toEqual([]);
      }
      expect(calls).toEqual([]);
      expect(env.VP_AUTH_CODE_LIMIT.keys).toEqual([]);
    });

    it("refuses anything but six digits before counting a try or asking Supabase", async () => {
      supabaseTakes();
      for (const code of [undefined, "", "12345", "1234567", "12345a", 123456, ["123456"]]) {
        const res = await post("/auth/step-up", { code }, signedIn);
        expect(await codeOf(res), JSON.stringify(code)).toBe("CODE_INVALID");
      }
      expect(calls).toEqual([]);
      expect(env.VP_AUTH_CODE_LIMIT.keys).toEqual([]);
    });

    it("counts each try with the sign-in's own, on the session, and past the limit asks nothing", async () => {
      env.VP_AUTH_CODE_LIMIT = new Limiter(2);
      supabaseTakes();
      answers[`/factors/${FACTOR}/verify`] = refusedBySupabase("mfa_verification_failed", 422);
      // The code step of the sign-in that made this session counts under the same key.
      await post(
        "/auth/verify",
        { code: "000000" },
        pendingCookie(session([], { aal: "aal1", id: sid })),
      );
      expect(await codeOf(await post("/auth/step-up", { code: "000000" }, signedIn))).toBe(
        "CODE_INVALID",
      );
      const before = calls.length;
      const res = await post("/auth/step-up", { code: "000000" }, signedIn);
      expect(res.status).toBe(429);
      expect(await codeOf(res)).toBe("RATE_LIMITED");
      expect(calls.length).toBe(before);
      expect(new Set(env.VP_AUTH_CODE_LIMIT.keys)).toEqual(new Set([`code|${sid}`]));
    });

    it("fails closed: no limiter, a limiter that breaks, no project configured", async () => {
      supabaseTakes();
      const broken = { limit: () => Promise.reject(new Error("down")) };
      const without: ((e: Record<string, unknown>) => void)[] = [
        (e) => delete e["VP_AUTH_CODE_LIMIT"],
        (e) => delete e["VP_AUTH_IP_LIMIT"],
        (e) => (e["VP_AUTH_CODE_LIMIT"] = broken),
        (e) => delete e["SUPABASE_URL"],
      ];
      const whole = { ...env };
      for (const change of without) {
        env = { ...whole };
        change(env as unknown as Record<string, unknown>);
        const res = await post("/auth/step-up", { code: "123456" }, signedIn);
        expect(res.status).toBe(503);
        expect(setCookies(res)).toEqual([]);
      }
      expect(calls).toEqual([]);
    });

    it("never signs anyone out: a wrong code, any limit, an outage, a lost authenticator", async () => {
      const verify = `/factors/${FACTOR}/verify`;
      const cases: [string, string, () => Response, string, number][] = [
        ["wrong", verify, refusedBySupabase("mfa_verification_failed", 422), "CODE_INVALID", 400],
        ["stale", verify, refusedBySupabase("mfa_challenge_expired", 422), "CODE_INVALID", 400],
        ["Supabase's limit", verify, refusedBySupabase("x", 429), "RATE_LIMITED", 429],
        ["down", verify, () => new Response("oops", { status: 500 }), "UNAVAILABLE", 503],
        ["half an answer", verify, () => Response.json({ access_token: "a" }), "UNAVAILABLE", 503],
        ["ended", "/user", refusedBySupabase("session_not_found", 403), "SESSION_INVALID", 401],
        ["none left", "/user", () => Response.json({ factors: [] }), "TWO_FACTOR_REQUIRED", 403],
        [
          "not two-step after it",
          verify,
          () => Response.json({ access_token: session([], { aal: "aal1" }), refresh_token: "r" }),
          "TWO_FACTOR_REQUIRED",
          403,
        ],
      ];
      for (const [why, path, answer, code, status] of cases) {
        env.VP_AUTH_CODE_LIMIT = new Limiter(5);
        supabaseTakes();
        answers[path] = answer;
        const res = await post("/auth/step-up", { code: "123456" }, signedIn);
        expect([res.status, await codeOf(res)], why).toEqual([status, code]);
        expect(setCookies(res), why).toEqual([]);
      }
      expect(supabaseCalls()).not.toContain("/logout?scope=local");
    });
  });

  /**
   * The owner's rule (D-257): after 10 wrong codes in an hour, no more codes for that session for an
   * hour, still signed in. The counting itself: test/code-cap.test.ts.
   */
  describe("ten wrong codes in an hour (D-257)", () => {
    const VERIFY = `/factors/${FACTOR}/verify`;
    const HOUR = 3_600_000;
    const wrong = refusedBySupabase("mfa_verification_failed", 422);
    const right = () => Response.json({ access_token: session([9_000]), refresh_token: "rt-new" });
    const outcome = async (r: Response): Promise<unknown[]> => [
      r.status,
      r.ok ? "ok" : await codeOf(r),
      r.headers.get("retry-after"),
    ];
    const WRONG = [400, "CODE_INVALID", null];
    const OK = [200, "ok", null];
    /** One code on this session, Supabase answering this about it. */
    const tryCode = (answer: () => Response, cookie = signedIn): Promise<Response> => {
      answers[VERIFY] = answer;
      return post("/auth/step-up", { code: "123456" }, cookie);
    };
    const nineWrong = async (): Promise<void> => {
      for (let i = 0; i < 9; i += 1) expect(await outcome(await tryCode(wrong))).toEqual(WRONG);
    };
    /** An answer that never comes, and the Worker's clock moved past its wait for one. */
    const silence = (): Promise<never> => {
      setImmediate(() => vi.advanceTimersByTime(3_000));
      return new Promise<never>(() => undefined);
    };
    const checkedCodes = (): number => calls.filter((c) => c.path === VERIFY).length;

    beforeEach(() => {
      supabaseTakes();
      // The minute's own limits are tested above.
      env.VP_AUTH_IP_LIMIT = new Limiter(1_000);
      env.VP_AUTH_CODE_LIMIT = new Limiter(1_000);
    });

    it("pauses codes for an hour, the right one too, and signs nobody out", async () => {
      await nineWrong();
      const tenth = await tryCode(wrong);
      expect(await outcome(tenth)).toEqual([429, "TOO_MANY_CODES", "3600"]);
      env.VP_CODE_CAP.ahead = HOUR - 90_000;
      const paused = await tryCode(right);
      const [status, code, wait] = await outcome(paused);
      expect([status, code]).toEqual([429, "TOO_MANY_CODES"]);
      expect(Number(wait)).toBeGreaterThan(80);
      expect(Number(wait)).toBeLessThanOrEqual(90);
      // The right one was not checked, nothing was signed out, and no cookie was touched.
      expect(checkedCodes()).toBe(10);
      expect(supabaseCalls()).not.toContain("/logout?scope=local");
      expect([...setCookies(tenth), ...setCookies(paused)]).toEqual([]);
      env.VP_CODE_CAP.ahead = HOUR;
      expect(await outcome(await tryCode(right))).toEqual(OK);
    });

    it("lets ten of forty codes sent at once be checked", async () => {
      const sent = await Promise.all(Array.from({ length: 40 }, () => tryCode(wrong)));
      expect(checkedCodes()).toBe(10);
      expect(sent.map((r) => r.status).filter((s) => s === 400)).toHaveLength(9);
      expect(sent.map((r) => r.status).filter((s) => s === 429)).toHaveLength(31);
    });

    it("a right code costs nothing, and forgives none of the wrong ones", async () => {
      await nineWrong();
      for (let i = 0; i < 12; i += 1) expect(await outcome(await tryCode(right))).toEqual(OK);
      expect((await outcome(await tryCode(wrong)))[1]).toBe("TOO_MANY_CODES");
    });

    it("counts per session, by the token's own session id, which is never stored as it is", async () => {
      await nineWrong();
      await tryCode(wrong);
      const other = `${COOKIES.access}=${session([2_000], { id: "s-other" })}; ${rt("rt-2")}`;
      expect(await outcome(await tryCode(right, other))).toEqual(OK);
      // The same session with newer tokens, and a page that names another one: still paused.
      const newer = `${COOKIES.access}=${session([8_000])}; ${rt("rt-3")}`;
      const body = { code: "123456", sessionId: "s-other", session_id: "s-other" };
      expect(await codeOf(await post("/auth/step-up", body, newer))).toBe("TOO_MANY_CODES");
      const hash = (id: string) => createHash("sha256").update(id).digest("hex");
      expect([...env.VP_CODE_CAP.counters.keys()]).toEqual([hash(sid), hash("s-other")]);
    });

    it("what the minute's own limit refuses is not one of the ten", async () => {
      env.VP_AUTH_CODE_LIMIT = new Limiter(0);
      for (let i = 0; i < 11; i += 1)
        expect((await outcome(await tryCode(wrong)))[1]).toBe("RATE_LIMITED");
      expect(env.VP_CODE_CAP.counters.size).toBe(0);
    });

    it("a token Supabase does not take spends nobody's tries", async () => {
      answers["/user"] = refusedBySupabase("bad_jwt", 403);
      expect(await outcome(await tryCode(right))).toEqual([401, "SESSION_INVALID", null]);
      expect(env.VP_CODE_CAP.counters.size).toBe(0);
    });

    it("keeps every try that may have been checked, and gives back one that never was", async () => {
      const none = (): Response => {
        throw new TypeError("no answer");
      };
      const down = () => new Response("oops", { status: 500 });
      const aal1 = () =>
        Response.json({ access_token: session([], { aal: "aal1" }), refresh_token: "r" });
      const CHALLENGE = `/factors/${FACTOR}/challenge`;
      const cases: [string, string, () => Response, string, "kept" | "given back"][] = [
        ["wrong", VERIFY, wrong, "CODE_INVALID", "kept"],
        ["stale", VERIFY, refusedBySupabase("mfa_challenge_expired", 422), "CODE_INVALID", "kept"],
        // Refused at Supabase's door: nobody looked at the code.
        [
          "Supabase's own limit",
          VERIFY,
          refusedBySupabase("over_request_rate_limit", 429),
          "RATE_LIMITED",
          "given back",
        ],
        // Perhaps checked: `/auth/refresh` would tell a guesser that it was right.
        ["checked, no answer", VERIFY, none, "UNAVAILABLE", "kept"],
        ["checked, an error", VERIFY, down, "UNAVAILABLE", "kept"],
        [
          "session over",
          VERIFY,
          refusedBySupabase("session_not_found", 403),
          "SESSION_INVALID",
          "kept",
        ],
        ["right, not two-step", VERIFY, aal1, "TWO_FACTOR_REQUIRED", "given back"],
        ["never sent, no answer", CHALLENGE, none, "UNAVAILABLE", "given back"],
        ["never sent, an error", CHALLENGE, down, "UNAVAILABLE", "given back"],
        [
          "never sent, a limit",
          CHALLENGE,
          refusedBySupabase("x", 429),
          "RATE_LIMITED",
          "given back",
        ],
        ["never sent, no id", CHALLENGE, () => Response.json({}), "UNAVAILABLE", "given back"],
      ];
      for (const [why, path, answer, code, fate] of cases) {
        env.VP_CODE_CAP = new MemoryCaps();
        supabaseTakes();
        await nineWrong();
        answers[VERIFY] = right;
        answers[path] = answer;
        const res = await post("/auth/step-up", { code: "123456" }, signedIn);
        // Only a tenth code said to be wrong announces the pause: about any other the page finds
        // out first whether it was accepted, or that the session is over.
        expect(await codeOf(res), why).toBe(code === "CODE_INVALID" ? "TOO_MANY_CODES" : code);
        expect(setCookies(res), why).toEqual([]);
        supabaseTakes();
        const next = await outcome(await tryCode(right));
        expect(next[1], why).toBe(fate === "kept" ? "TOO_MANY_CODES" : "ok");
      }
    });

    it("fails closed: no counter, one that breaks, one that never answers", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const lines: unknown[] = [];
      vi.spyOn(console, "error").mockImplementation((line: string) => {
        lines.push((JSON.parse(line) as { event: string }).event);
      });
      const broken: unknown[] = [
        undefined,
        {
          getByName: () => {
            throw new Error("down");
          },
        },
        { getByName: () => ({ take: () => Promise.reject(new Error("down")) }) },
        { getByName: () => ({ take: silence }) },
      ];
      for (const cap of broken) {
        env = { ...env, VP_CODE_CAP: cap as MemoryCaps };
        const res = await tryCode(right);
        expect(await outcome(res)).toEqual([503, "UNAVAILABLE", null]);
        expect(setCookies(res)).toEqual([]);
      }
      expect(checkedCodes()).toBe(0);
      expect(lines).toEqual(broken.flatMap(() => ["code_cap_failed", "auth_refused"]));
    });

    it("an accepted code stays accepted when its try cannot be given back", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      for (const giveBack of [() => Promise.reject(new Error("down")), silence]) {
        const real = new MemoryCaps();
        const cap = { getByName: (n: string) => ({ ...real.getByName(n), giveBack }) };
        env = { ...env, VP_CODE_CAP: cap as unknown as MemoryCaps };
        const res = await tryCode(right);
        expect(res.status).toBe(200);
        expect(setCookies(res)).toHaveLength(2);
      }
    });

    it("is not the sign-in's or the set-up's rule, and neither takes a signed-in session's code", async () => {
      const cookieOf = (name: string, a: string) =>
        `${name}=${Buffer.from(JSON.stringify({ a, r: "rt", f: FACTOR })).toString("base64url")}`;
      const steps = [
        ["/auth/verify", COOKIES.pending],
        ["/auth/enrol/verify", COOKIES.enrol],
      ] as const;
      for (const [path, name] of steps) {
        answers[VERIFY] = wrong;
        const signingIn = cookieOf(name, session([], { aal: "aal1" }));
        expect(await codeOf(await post(path, { code: "123456" }, signingIn))).toBe("CODE_INVALID");
        // A signed-in session's token put there by hand would be a way around the count.
        calls = [];
        env.VP_AUTH_CODE_LIMIT = new Limiter(5);
        const res = await post(path, { code: "123456" }, cookieOf(name, old));
        expect([res.status, await codeOf(res)]).toEqual([401, "SESSION_INVALID"]);
        expect([calls, env.VP_AUTH_CODE_LIMIT.keys]).toEqual([[], []]);
      }
      expect(env.VP_CODE_CAP.counters.size).toBe(0);
    });
  });

  describe("POST /auth/refresh", () => {
    it("gives the session new tokens, both cookies together, and says when the newest code was taken", async () => {
      const access = session([2_000, 7_000, 5_000]);
      renewsTo(access);
      const res = await post("/auth/refresh", {}, signedIn);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, twoFactorAt: 7_000 });
      expect(setTo(res, COOKIES.access)).toBe(access);
      expect(refreshTokenIn(res)).toBe("rt-new");
      expect(refreshMaxAge(res)).toBe(12 * 3_600);
      expect(calls.map((c) => [c.path, c.body])).toEqual([
        ["/token?grant_type=refresh_token", JSON.stringify({ refresh_token: "rt-old" })],
      ]);
    });

    it("needs no access token, which may have run out", async () => {
      renewsTo(session([2_000]));
      expect((await post("/auth/refresh", {}, rt("rt-old"))).status).toBe(200);
    });

    it("changes nothing when it fails, whatever the reason", async () => {
      const cases: [() => Response, string][] = [
        [refusedBySupabase("refresh_token_not_found", 400), "SESSION_INVALID"],
        [refusedBySupabase("x", 429), "RATE_LIMITED"],
        [() => new Response("oops", { status: 500 }), "UNAVAILABLE"],
        [
          () => Response.json({ access_token: session([], { aal: "aal1" }), refresh_token: "r" }),
          "SESSION_INVALID",
        ],
      ];
      for (const [answer, code] of cases) {
        answers["/token?grant_type=refresh_token"] = answer;
        const res = await post("/auth/refresh", {}, signedIn);
        expect(await codeOf(res)).toBe(code);
        expect(setCookies(res)).toEqual([]);
      }
    });

    it("asks Supabase nothing without a live session", async () => {
      const over = `${COOKIES.refresh}=${String(now() - 5)}.rt`;
      for (const cookie of [undefined, `${COOKIES.access}=${old}`, over]) {
        const res = await post("/auth/refresh", {}, cookie);
        expect(await codeOf(res)).toBe("SESSION_INVALID");
      }
      expect(calls).toEqual([]);
    });
  });

  for (const path of ["/auth/step-up", "/auth/refresh"]) {
    it(`${path}: the same checks as every /auth POST`, async () => {
      supabaseTakes();
      renewsTo(session([2_000]));
      for (const origin of ["https://evil.example", "null", `${ORIGIN}.evil.example`]) {
        const res = await post(path, { code: "123456" }, signedIn, { origin });
        expect([res.status, await codeOf(res)]).toEqual([403, "FORBIDDEN"]);
      }
      const get = await worker.fetch(
        new Request(`${ORIGIN}${path}`, { headers: { cookie: signedIn } }),
        env,
        {},
      );
      expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"]);
      expect(calls).toEqual([]);
      env.VP_AUTH_IP_LIMIT = new Limiter(0);
      const res = await post(path, { code: "123456" }, signedIn);
      expect([res.status, await codeOf(res)]).toEqual([429, "RATE_LIMITED"]);
      expect(setCookies(res)).toEqual([]);
      expect(calls).toEqual([]);
    });
  }

  it("logs neither the code nor a token, only the refusal's code and id", async () => {
    const lines: string[] = [];
    for (const kind of ["error", "log", "info", "warn", "debug"] as const) {
      vi.spyOn(console, kind).mockImplementation((...line: unknown[]) => {
        lines.push(line.map(String).join(" "));
      });
    }
    supabaseTakes();
    renewsTo(session([2_000]));
    await post("/auth/refresh", {}, signedIn);
    await post("/auth/step-up", { code: "246813" }, signedIn);
    expect(lines).toEqual([]);
    answers[`/factors/${FACTOR}/verify`] = refusedBySupabase("mfa_verification_failed", 422);
    const refused = await post("/auth/step-up", { code: "246813" }, signedIn);
    const { code, requestId } = await errorOf(refused);
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      { event: "auth_refused", route: "/auth/step-up", status: "400", code, requestId },
    ]);
    expect(lines.join()).not.toMatch(/246813|rt-|ey[A-Za-z0-9]/);
  });
});
