import { ERROR_CODES, RPC, WEB_ENTRYPOINT } from "@heydovo/contracts";
import type {
  KnownErrorCode,
  LinkPurpose,
  StaffRole,
  VendorStaffRole,
  VendorStatus,
} from "@heydovo/contracts";
import { RPC_FIXTURES } from "@heydovo/contracts/fixtures";
import { createFake, fakeError } from "@heydovo/sdk/testing";
import type { Fake } from "@heydovo/sdk/testing";
import { vi } from "vitest";

import { gatewayFromEnv } from "../src/index";
import { BINDINGS, ROUTES } from "../src/routes";
import type { Route } from "../src/routes";
import type { ApplicantSession, ResolvedLink, StaffSession, VendorSession } from "../src/upstream";

/**
 * A world of fakes for the gateway's tests: every service binding the route table needs is a
 * packages/sdk fake (validated against packages/contracts), auth-security's session and link checks
 * answer from tables the test fills, and Cloudflare's Turnstile and Access certificate endpoints
 * are a fake `fetch`. The gateway under test is the real one, built from an env object
 * (`gatewayFromEnv`), so the wiring from env to clients is tested too.
 *
 * Token-shaped values here are deliberately repetitive so no secret scanner mistakes them for real.
 */

export const TEAM_DOMAIN = "heydovo-test.cloudflareaccess.com";
/** A made-up audience tag: 64 hex characters, built here so no scanner reads it as a key. */
export const ACCESS_AUD = Array.from({ length: 64 }, (_, i) => (i % 16).toString(16)).join("");
/** One origin per web app (ALLOWED_ORIGINS binds each origin to its app). */
export const ORIGINS = {
  "secure-pages": "https://heydovo.test",
  "vendor-portal": "https://vendors.heydovo.test",
  "admin-portal": "https://admin.heydovo.test",
} as const;
export const ALLOWED_ORIGINS = `secure_pages=${ORIGINS["secure-pages"]},vendor_portal=${ORIGINS["vendor-portal"]},admin_portal=${ORIGINS["admin-portal"]}`;
/** Turnstile tokens the fake siteverify accepts, each solved on one app's host. */
export const TURNSTILE_OK = "ok-ok-ok-ok-ok-ok";
export const TURNSTILE_VENDOR = "ok-ok-ok-vendors";
export const TURNSTILE_ADMIN = "ok-ok-ok-admin";
const TURNSTILE_HOSTS: Record<string, string> = {
  [TURNSTILE_OK]: "heydovo.test",
  [TURNSTILE_VENDOR]: "vendors.heydovo.test",
  [TURNSTILE_ADMIN]: "admin.heydovo.test",
};
export const turnstileFor = (app: keyof typeof ORIGINS): string =>
  app === "vendor-portal"
    ? TURNSTILE_VENDOR
    : app === "admin-portal"
      ? TURNSTILE_ADMIN
      : TURNSTILE_OK;
export const TURNSTILE_SECRET = "test-turnstile-secret-not-real";
export const CLIENT_IP = "203.0.113.7";
export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const CERTS_URL = `https://${TEAM_DOMAIN}/cdn-cgi/access/certs`;

/** A valid UUID v7 that differs by its last digits, as in the contract fixtures. */
export const uid = (n: number): string =>
  `0193a5b0-7c3e-7d2a-9f41-${n.toString(16).padStart(12, "0")}`;

export const VENDOR_A = uid(0xa1);
export const VENDOR_B = uid(0xb2);
export const USER_A = uid(0x1001);
export const ORDER_A = uid(0x5001);
export const STAFF_ID = uid(0x7001);
/** The staff member's email: auth-security's answer and the Access JWT's claim by default. */
export const STAFF_EMAIL = "staff@heydovo.test";

export const MINUTE = 60_000;

const AUTH = "auth-security-service";

// --- Access JWTs (RS256, signed here with a key the fake certificate endpoint publishes) --------

interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey;
}

let keyPairs: Promise<{ main: SigningKey; other: SigningKey }> | undefined;

async function newKey(kid: string): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { kid, privateKey: pair.privateKey, publicJwk };
}

/** Two key pairs for the whole test file: the one the team publishes and one it does not. */
export function signingKeys(): Promise<{ main: SigningKey; other: SigningKey }> {
  keyPairs ??= Promise.all([newKey("kid-main"), newKey("kid-other")]).then(([main, other]) => ({
    main,
    other,
  }));
  return keyPairs;
}

const b64url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};
const b64json = (value: unknown): string => b64url(new TextEncoder().encode(JSON.stringify(value)));

export interface AccessTokenOptions {
  claims?: Record<string, unknown>;
  header?: Record<string, unknown>;
  /** Sign with the key the team does not publish (a forged token). */
  signWith?: "main" | "other";
  /** Replace the signature with this text. */
  signature?: string;
}

export async function accessJwt(nowMs: number, options: AccessTokenOptions = {}): Promise<string> {
  const keys = await signingKeys();
  const key = options.signWith === "other" ? keys.other : keys.main;
  const header = { alg: "RS256", kid: keys.main.kid, typ: "JWT", ...options.header };
  const nowS = Math.floor(nowMs / 1000);
  const claims = {
    iss: `https://${TEAM_DOMAIN}`,
    aud: [ACCESS_AUD],
    sub: "access-subject",
    email: STAFF_EMAIL,
    type: "app",
    iat: nowS - 60,
    nbf: nowS - 60,
    exp: nowS + 600,
    ...options.claims,
  };
  const signingInput = `${b64json(header)}.${b64json(claims)}`;
  if (options.signature !== undefined) return `${signingInput}.${options.signature}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key.privateKey,
      new TextEncoder().encode(signingInput),
    ),
  );
  return `${signingInput}.${b64url(signature)}`;
}

// --- A fake rate limiter with the Workers binding's shape ----------------------------------------

export interface FakeLimiter extends RateLimit {
  readonly keys: string[];
  readonly counts: Map<string, number>;
  fail: boolean;
}

export function fakeLimiter(limit: number): FakeLimiter {
  const counts = new Map<string, number>();
  const keys: string[] = [];
  const limiter: FakeLimiter = {
    keys,
    counts,
    fail: false,
    limit(options) {
      if (limiter.fail) return Promise.reject(new Error("rate limiter unavailable"));
      keys.push(options.key);
      const next = (counts.get(options.key) ?? 0) + 1;
      counts.set(options.key, next);
      return Promise.resolve({ success: next <= limit });
    },
  };
  return limiter;
}

// --- The world ------------------------------------------------------------------------------------

export interface RecordedCall {
  binding: string;
  service: string;
  method: string;
  input: unknown;
  correlationId: string;
}

export interface WorldOptions {
  env?: Record<string, unknown>;
  limits?: { standard?: number; strict?: number; signup?: number };
  now?: () => number;
}

type Entry<T> = T | KnownErrorCode;

const isCode = (value: unknown): value is KnownErrorCode =>
  typeof value === "string" && Object.hasOwn(ERROR_CODES, value);

export interface World {
  env: Record<string, unknown>;
  gateway: (request: Request) => Promise<Response>;
  fakes: Record<string, Fake<Record<string, never>>>;
  links: Map<string, Entry<ResolvedLink>>;
  vendors: Map<string, Entry<VendorSession>>;
  staff: Map<string, Entry<StaffSession>>;
  applicants: Map<string, Entry<ApplicantSession>>;
  limiters: { standard: FakeLimiter; strict: FakeLimiter; signup: FakeLimiter };
  fetch: ReturnType<typeof vi.fn<typeof fetch>>;
  /**
   * Siteverify answers success for the TURNSTILE_* tokens, with the host each was solved on
   * (`hostname` overrides it), unless `mode` says otherwise.
   */
  siteverify: {
    mode: "normal" | "down" | "not_json" | "http_500" | "redirect";
    hostname?: string | null;
  };
  certs: { mode: "normal" | "down" | "rotated" };
  now: () => number;
  /** Every log line the gateway wrote, parsed. */
  logLines: Record<string, unknown>[];
  calls(): RecordedCall[];
  /** Calls that reached a service binding other than auth-security's session and link checks. */
  serviceCalls(): RecordedCall[];
  link(options?: LinkOptions): string;
  vendorJwt(options?: VendorOptions): string;
  staffJwt(options?: StaffOptions): string;
  applicantJwt(options?: { email?: string; authUserId?: string }): string;
  accessJwt(options?: AccessTokenOptions): Promise<string>;
  credentialsFor(route: Route, options?: CredentialOptions): Promise<Record<string, string>>;
  post(
    target: Route | string,
    body?: unknown,
    headers?: Record<string, string>,
    init?: { method?: string; rawBody?: string; edge?: boolean },
  ): Promise<Response>;
  /** A request with the route's own credentials and its fixture body. */
  send(
    route: Route,
    options?: CredentialOptions & { body?: unknown; headers?: Record<string, string> },
  ): Promise<Response>;
}

export interface LinkOptions {
  purpose?: LinkPurpose;
  otpVerified?: boolean;
  /** resolveLink's `otpRequired`; defaults to whether an OTP was verified. */
  otpRequired?: boolean;
  userId?: string;
  refType?: "order" | "booking";
  refId?: string;
  expiresAt?: string;
  noRef?: boolean;
}

export interface VendorOptions {
  role?: VendorStaffRole;
  status?: VendorStatus;
  vendorId?: string;
  twoFactorAt?: string;
}

export interface StaffOptions {
  role?: StaffRole;
  twoFactorAt?: string;
  email?: string;
}

export interface CredentialOptions {
  purpose?: LinkPurpose;
  role?: VendorStaffRole | StaffRole;
  status?: VendorStatus;
  otpVerified?: boolean;
  otpRequired?: boolean;
  twoFactorAt?: string;
  turnstile?: string | null;
  vendorId?: string;
  ip?: string | null;
  origin?: string;
}

let serial = 0;

export async function makeWorld(options: WorldOptions = {}): Promise<World> {
  const now = options.now ?? (() => Date.now());
  const links = new Map<string, Entry<ResolvedLink>>();
  const vendors = new Map<string, Entry<VendorSession>>();
  const staff = new Map<string, Entry<StaffSession>>();
  const applicants = new Map<string, Entry<ApplicantSession>>();
  const siteverify: World["siteverify"] = { mode: "normal" };
  const certs: World["certs"] = { mode: "normal" };
  const keys = await signingKeys();

  const lookup = <T>(table: Map<string, Entry<T>>, key: string, missing: KnownErrorCode): T => {
    const found = table.get(key);
    if (found === undefined) throw fakeError(missing);
    if (isCode(found)) throw fakeError(found);
    return found;
  };

  const fakes: Record<string, Fake<Record<string, never>>> = {};
  const stubs: Record<string, unknown> = {};
  /** Every call that reached any binding, in the order it was made. */
  const log: RecordedCall[] = [];
  for (const spec of BINDINGS) {
    const fixtures = RPC_FIXTURES[spec.service] ?? {};
    const handlers: Record<string, (input: never) => unknown> = {};
    for (const method of spec.methods) {
      const output = fixtures[method]?.output.valid[0];
      handlers[method] = () => structuredClone(output);
    }
    if (spec.service === AUTH) {
      handlers["resolveLink"] = (input: { token: string }) =>
        lookup(links, input.token, "LINK_INVALID");
      handlers["verifyVendorSession"] = (input: { jwt: string }) =>
        lookup(vendors, input.jwt, "SESSION_INVALID");
      handlers["verifyApplicantSession"] = (input: { jwt: string }) =>
        lookup(applicants, input.jwt, "SESSION_INVALID");
      handlers["verifyStaffSession"] = (input: { jwt: string }) =>
        lookup(staff, input.jwt, "SESSION_INVALID");
    }
    const methods = RPC[spec.service as keyof typeof RPC] as unknown as Record<string, never>;
    const fake = createFake(methods, handlers as never);
    fakes[spec.name] = fake;
    // What the gateway binds: records each call, then hands it to the fake (looked up at call
    // time, so a test can replace one of the fake's methods).
    const recording: Record<string, (input: unknown, meta: { correlationId: string }) => unknown> =
      {};
    for (const method of Object.keys(methods)) {
      recording[method] = (input, meta) => {
        log.push({
          binding: spec.name,
          service: spec.service,
          method,
          input,
          correlationId: meta.correlationId,
        });
        return fake.stub[method]?.(input, meta);
      };
    }
    stubs[spec.name] = recording;
  }

  const limiters = {
    standard: fakeLimiter(options.limits?.standard ?? 1_000),
    strict: fakeLimiter(options.limits?.strict ?? 1_000),
    signup: fakeLimiter(options.limits?.signup ?? 1_000),
  };

  const fetchMock = vi.fn<typeof fetch>((input, init) => {
    const url = urlOf(input);
    // Build the request as the runtime would, so an option workerd refuses fails the test.
    new Request(url, init);
    if (url === SITEVERIFY_URL) {
      if (siteverify.mode === "down") return Promise.reject(new Error("network down"));
      if (siteverify.mode === "http_500")
        return Promise.resolve(new Response("oops", { status: 500 }));
      if (siteverify.mode === "not_json") return Promise.resolve(new Response("<html>"));
      if (siteverify.mode === "redirect") {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } }),
        );
      }
      const raw = typeof init?.body === "string" ? init.body : "{}";
      const body = JSON.parse(raw) as { response?: string };
      const host = TURNSTILE_HOSTS[body.response ?? ""];
      const success = host !== undefined;
      const hostname = siteverify.hostname === undefined ? host : siteverify.hostname;
      return Promise.resolve(
        Response.json({
          success,
          "error-codes": success ? [] : ["invalid-input-response"],
          ...(success && hostname !== null ? { hostname } : {}),
        }),
      );
    }
    if (url === CERTS_URL) {
      if (certs.mode === "down") return Promise.reject(new Error("network down"));
      const published =
        certs.mode === "rotated"
          ? [{ ...keys.other.publicJwk, kid: keys.other.kid, alg: "RS256", use: "sig" }]
          : [{ ...keys.main.publicJwk, kid: keys.main.kid, alg: "RS256", use: "sig" }];
      return Promise.resolve(Response.json({ keys: published, public_cert: {} }));
    }
    return Promise.reject(new Error(`unexpected fetch to ${url}`));
  });

  const env: Record<string, unknown> = {
    SERVICE_NAME: "api-gateway",
    ENVIRONMENT: "local",
    LOG_LEVEL: "error",
    ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
    ACCESS_AUD,
    ALLOWED_ORIGINS,
    TURNSTILE_SECRET_KEY: TURNSTILE_SECRET,
    RATE_LIMIT_STANDARD: limiters.standard,
    RATE_LIMIT_STRICT: limiters.strict,
    RATE_LIMIT_SIGNUP: limiters.signup,
    ...stubs,
    ...options.env,
  };

  const logLines: Record<string, unknown>[] = [];
  const gateway = gatewayFromEnv(env, {
    fetch: fetchMock,
    now,
    sink: (line) => logLines.push(JSON.parse(line) as Record<string, unknown>),
  });

  const calls = (): RecordedCall[] => [...log];

  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

  const world: World = {
    env,
    gateway,
    logLines,
    fakes,
    links,
    vendors,
    staff,
    applicants,
    limiters,
    fetch: fetchMock,
    siteverify,
    certs,
    now,
    calls,
    serviceCalls: () =>
      calls().filter(
        (call) =>
          !(
            call.service === AUTH &&
            [
              "resolveLink",
              "verifyVendorSession",
              "verifyApplicantSession",
              "verifyStaffSession",
            ].includes(call.method)
          ),
      ),
    link(linkOptions = {}) {
      serial += 1;
      const token = `lnk${String(serial).padStart(5, "0")}`.padEnd(43, "x");
      const purpose = linkOptions.purpose ?? "pin_approve";
      links.set(token, {
        purpose,
        locale: "en",
        // A vendor link names its action and store and takes no PIN (the contract's resolveLink
        // refine, D-090); every other purpose carries a customer's view.
        ...(purpose === "vendor_action"
          ? {
              pinState: "not_set" as const,
              vendorAction: { action: "pause" as const, storeName: "Main St" },
            }
          : { firstName: "Francis", amountCents: 3564, pinState: "ok" as const }),
        expiresAt: linkOptions.expiresAt ?? iso(now() + 30 * MINUTE),
        linkId: uid(0x7000 + serial),
        otpRequired: linkOptions.otpRequired ?? linkOptions.otpVerified === true,
        ...(linkOptions.otpVerified === true ? { otpVerifiedAt: iso(now() - MINUTE) } : {}),
        userId: linkOptions.userId ?? USER_A,
        ...(linkOptions.noRef === true
          ? {}
          : { refType: linkOptions.refType ?? "order", refId: linkOptions.refId ?? ORDER_A }),
      });
      return token;
    },
    vendorJwt(vendorOptions = {}) {
      serial += 1;
      const jwt = `vendor${serial}.payload.signature`;
      vendors.set(jwt, {
        twoFactorAt: vendorOptions.twoFactorAt ?? iso(now() - 2 * MINUTE),
        authUserId: uid(0x2000 + serial),
        staffId: uid(0x3000 + serial),
        vendorId: vendorOptions.vendorId ?? VENDOR_A,
        role: vendorOptions.role ?? "owner",
        vendorStatus: vendorOptions.status ?? "approved",
        locationIds: [uid(0x4000)],
      });
      return jwt;
    },
    staffJwt(staffOptions = {}) {
      serial += 1;
      const jwt = `staff${serial}.payload.signature`;
      staff.set(jwt, {
        twoFactorAt: staffOptions.twoFactorAt ?? iso(now() - 2 * MINUTE),
        staffId: STAFF_ID,
        role: staffOptions.role ?? "owner",
        email: staffOptions.email ?? STAFF_EMAIL,
      });
      return jwt;
    },
    applicantJwt(applicantOptions = {}) {
      serial += 1;
      const jwt = `applicant${serial}.payload.signature`;
      applicants.set(jwt, {
        authUserId: applicantOptions.authUserId ?? uid(0x6000 + serial),
        email: applicantOptions.email ?? `applicant${String(serial)}@shop.test`,
        twoFactorAt: iso(now() - 2 * MINUTE),
      });
      return jwt;
    },
    accessJwt: (tokenOptions) => accessJwt(now(), tokenOptions),
    async credentialsFor(route, credentialOptions = {}) {
      const headers: Record<string, string> = {};
      const proof = route.web.proof;
      if (proof.kind === "link") {
        headers["x-link-token"] = world.link({
          purpose: credentialOptions.purpose ?? proof.purposes[0] ?? "pin_approve",
          otpVerified: credentialOptions.otpVerified ?? proof.stepUp === "otp",
          ...(credentialOptions.otpRequired === undefined
            ? {}
            : { otpRequired: credentialOptions.otpRequired }),
        });
      } else if (proof.kind === "vendor_session") {
        headers["authorization"] = `Bearer ${world.vendorJwt({
          role:
            (credentialOptions.role as VendorStaffRole | undefined) ?? proof.roles[0] ?? "owner",
          status: credentialOptions.status ?? "approved",
          ...(credentialOptions.vendorId === undefined
            ? {}
            : { vendorId: credentialOptions.vendorId }),
          ...(credentialOptions.twoFactorAt === undefined
            ? {}
            : { twoFactorAt: credentialOptions.twoFactorAt }),
        })}`;
      } else if (proof.kind === "staff_session") {
        headers["authorization"] = `Bearer ${world.staffJwt({
          role: (credentialOptions.role as StaffRole | undefined) ?? proof.roles[0] ?? "owner",
          ...(credentialOptions.twoFactorAt === undefined
            ? {}
            : { twoFactorAt: credentialOptions.twoFactorAt }),
        })}`;
        headers["cf-access-jwt-assertion"] = await world.accessJwt();
      } else {
        headers["authorization"] = `Bearer ${world.applicantJwt({ email: "owner@shop.test" })}`;
      }
      if (route.web.turnstile && credentialOptions.turnstile !== null) {
        headers["x-turnstile-token"] = credentialOptions.turnstile ?? turnstileFor(route.web.app);
      }
      if (credentialOptions.ip !== null)
        headers["cf-connecting-ip"] = credentialOptions.ip ?? CLIENT_IP;
      if (credentialOptions.origin !== undefined) headers["origin"] = credentialOptions.origin;
      return headers;
    },
    post(target, body, headers = {}, init = {}) {
      const path = typeof target === "string" ? target : target.path;
      const method = init.method ?? "POST";
      const hasBody = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
      const payload = init.rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
      // A request that came through Cloudflare's edge has `cf` (and CF-Connecting-IP); one from an
      // app's server over a service binding has neither, unless the app forwards them.
      const edge = init.edge ?? Object.hasOwn(headers, "cf-connecting-ip");
      const requestInit: RequestInit & { cf?: Record<string, unknown> } = {
        method,
        headers: {
          ...(hasBody && payload !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        ...(hasBody && payload !== undefined ? { body: payload } : {}),
        ...(edge ? { cf: { country: "CA" } } : {}),
      };
      return world.gateway(new Request(`https://api.heydovo.test${path}`, requestInit));
    },
    async send(route, sendOptions = {}) {
      const headers = {
        ...(await world.credentialsFor(route, sendOptions)),
        ...sendOptions.headers,
      };
      return world.post(route, sendOptions.body ?? bodyFor(route), headers);
    },
  };
  return world;
}

/** The route's first valid contract fixture, without the fields the gateway supplies. */
export function bodyFor(route: Route): Record<string, unknown> {
  const fixture = RPC_FIXTURES[route.service]?.[route.name]?.input.valid[0];
  return Object.fromEntries(
    Object.entries(fixture as Record<string, unknown>).filter(
      ([field, value]) => value !== undefined && !route.web.supplied.includes(field),
    ),
  );
}

export const routesBy = (predicate: (route: Route) => boolean): Route[] =>
  [...ROUTES.values()].filter(predicate);

export const routeOf = (id: string): Route => {
  const route = [...ROUTES.values()].find((candidate) => candidate.id === id);
  if (route === undefined) throw new Error(`no route ${id}`);
  return route;
};

export const entrypointOf = (route: Route): string => WEB_ENTRYPOINT[route.web.app];

export interface ErrorJson {
  error: { code: string; message: string; requestId: string; details?: unknown };
}

export async function errorOf(response: Response): Promise<ErrorJson["error"]> {
  return (await response.json<ErrorJson>()).error;
}

/** The URL a fetch was made to. */
export const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/** The text body a fetch sent. */
export const bodyText = (init: RequestInit | undefined): string =>
  typeof init?.body === "string" ? init.body : "";

/** ISO time in whole seconds, as the contracts write it. */
export const isoAt = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
