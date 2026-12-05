import { memoryEmailStore } from "./email-helpers";
import type { MemoryEmailStore } from "./email-helpers";
import { memorySetupEmailStore } from "./setup-email-helpers";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import type { Logger } from "../src/lib/logger";
import type { Deps } from "../src/handlers";
import type { LiveSessionCheck } from "../src/live-session";
import type { PinState, UserProfile, VendorStatusSource } from "../src/sources";
import { noPinState, noUserProfiles } from "../src/sources";
import type { AuthStore, BlockRow, LinkRow, StaffRoleRow, VendorStaffRow } from "../src/store";
import { refuse } from "../src/refuse";
import { createSessionVerifier } from "../src/supabase-jwt";
import type { SessionVerifier } from "../src/supabase-jwt";
import { SETTINGS_DEFAULTS } from "@heydovo/contracts";
import type { VendorStatus } from "@heydovo/contracts";
import { noResetChecks } from "../src/pins";
import type { ResetCheckSource } from "../src/pins";
import { fakeHasher, memoryPinStore } from "./pin-helpers";
import type { FakeHasher, MemoryPinStore } from "./pin-helpers";
import { memoryVendorStore } from "./vendor-helpers";
import type { MemoryVendorStore } from "./vendor-helpers";
import { memoryPasskeyStore, ORIGIN, RP_ID } from "./passkey-helpers";
import type { MemoryPasskeyStore } from "./passkey-helpers";
import type { OtpSender } from "../src/otp";
import { otpHasherFrom } from "../src/otp";

/**
 * Test helpers. Every key here is generated in the test run and thrown away: nothing that looks
 * like a real key or token is written in the repository (the pre-commit hook runs gitleaks).
 */

export const SUPABASE_URL = "https://project-under-test.supabase.test";
export const JWKS_URL = `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`;
export const ISSUER = `${SUPABASE_URL}/auth/v1`;
/** A fixed clock: 2026-12-02T12:00:00Z. */
export const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
export const NOW_S = Math.floor(NOW / 1000);

const encoder = new TextEncoder();

export function base64Url(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export const jsonPart = (value: unknown): string =>
  base64Url(encoder.encode(JSON.stringify(value)));

/** A random secure-link token: 32 bytes, base64url (43 characters), made fresh for each test. */
export function newLinkToken(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string };
}

/** A fresh EC P-256 key pair, as a Supabase project's asymmetric signing key would be. */
export async function newSigningKey(kid = `test-${uuidv7()}`): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: {
      kty: "EC",
      crv: "P-256",
      x: exported.x ?? "",
      y: exported.y ?? "",
      kid,
      alg: "ES256",
      use: "sig",
    },
  };
}

export async function signEs256(
  key: SigningKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> {
  const head = jsonPart({ alg: "ES256", typ: "JWT", kid: key.kid, ...header });
  const body = jsonPart(claims);
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key.privateKey,
    encoder.encode(`${head}.${body}`),
  );
  return `${head}.${body}.${base64Url(signature)}`;
}

/** HS256 signed with the public key's JSON as the HMAC secret (the classic alg-confusion attack). */
export async function signHs256WithPublicKey(
  key: SigningKey,
  claims: Record<string, unknown>,
): Promise<string> {
  const head = jsonPart({ alg: "HS256", typ: "JWT", kid: key.kid });
  const body = jsonPart(claims);
  const secret = await crypto.subtle.importKey(
    "raw",
    encoder.encode(JSON.stringify(key.publicJwk)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", secret, encoder.encode(`${head}.${body}`));
  return `${head}.${body}.${base64Url(signature)}`;
}

/** Supabase-shaped access-token claims for an AAL2 session with a TOTP sign-in. */
export function claimsFor(
  authUserId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: "authenticated",
    role: "authenticated",
    sub: authUserId,
    email: "person@example.com",
    exp: NOW_S + 3540,
    iat: NOW_S - 60,
    aal: "aal2",
    amr: [
      { method: "totp", timestamp: NOW_S - 120 },
      { method: "password", timestamp: NOW_S - 180 },
    ],
    session_id: crypto.randomUUID(),
    is_anonymous: false,
    app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: {},
    ...overrides,
  };
}

export interface FakeJwks {
  fetch: typeof fetch;
  calls: number;
  setKeys(keys: unknown[]): void;
  fail(status: number | "network" | "garbage"): void;
  /** Answer this exact body (200) instead of the keys. */
  setBody(body: string): void;
  /** The init of every request made, to check them. */
  inits: (RequestInit | undefined)[];
  urls: string[];
}

export function fakeJwks(keys: unknown[]): FakeJwks {
  let current: unknown[] = keys;
  let failure: number | "network" | "garbage" | undefined;
  let body: string | undefined;
  const state: FakeJwks = {
    calls: 0,
    inits: [],
    urls: [],
    setKeys(next) {
      current = next;
      failure = undefined;
    },
    fail(kind) {
      failure = kind;
    },
    setBody(text) {
      body = text;
    },
    fetch: (input, init) => {
      state.calls += 1;
      state.inits.push(init);
      state.urls.push(input instanceof Request ? input.url : input.toString());
      if (failure === "network") return Promise.reject(new Error("network down"));
      if (failure === "garbage") return Promise.resolve(new Response("not json", { status: 200 }));
      if (failure !== undefined) return Promise.resolve(new Response("{}", { status: failure }));
      if (body !== undefined) return Promise.resolve(new Response(body, { status: 200 }));
      return Promise.resolve(Response.json({ keys: current }));
    },
  };
  return state;
}

export interface Clock {
  now: () => number;
  advance(ms: number): void;
}

export function fixedClock(start = NOW): Clock {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
    },
  };
}

export function verifierWith(jwks: FakeJwks, clock: Clock): SessionVerifier {
  return createSessionVerifier({
    supabaseUrl: SUPABASE_URL,
    jwksUrl: JWKS_URL,
    fetch: jwks.fetch,
    now: clock.now,
  });
}

/** An in-memory `authsec` that records every lookup it was asked for. */
export interface MemoryStore extends AuthStore {
  links: LinkRow[];
  /** The hash each link was stored under, by link id. */
  linkHashes: Map<string, string>;
  blocks: BlockRow[];
  staff: StaffRoleRow[];
  vendorStaff: VendorStaffRow[];
  /** `vendor_status_cache`: vendor id → status. */
  vendorStatusCache: Map<string, VendorStatus>;
  /** `staff_session_seen`: session id → the sign-in and when it was last seen (ms). */
  staffSeen: Map<string, { authUserId: string; lastSeenAt: number }>;
  lookups: string[];
  /** The kinds each `listBlocksOfKinds` call asked for. */
  kindQueries: string[][];
  failNext: boolean;
}

export function memoryStore(now: () => number = () => NOW): MemoryStore {
  const store: MemoryStore = {
    links: [],
    linkHashes: new Map(),
    blocks: [],
    staff: [],
    vendorStaff: [],
    vendorStatusCache: new Map(),
    staffSeen: new Map(),
    lookups: [],
    kindQueries: [],
    failNext: false,
    findLinkByTokenHash(tokenHash) {
      store.lookups.push(tokenHash);
      if (store.failNext) {
        store.failNext = false;
        return Promise.reject(new Error("connection refused"));
      }
      const link = store.links.find((row) => store.linkHashes.get(row.id) === tokenHash);
      return Promise.resolve(link);
    },
    listBlocks(subjectType, subjectId, limit) {
      return Promise.resolve(
        store.blocks
          .filter((row) => row.subjectType === subjectType && row.subjectId === subjectId)
          .sort((a, b) => b.setAt.getTime() - a.setAt.getTime())
          .slice(0, limit),
      );
    },
    listBlocksOfKinds(subjectType, subjectId, kinds, limit) {
      store.kindQueries.push([...kinds]);
      return Promise.resolve(
        store.blocks
          .filter(
            (row) =>
              row.subjectType === subjectType &&
              row.subjectId === subjectId &&
              kinds.includes(row.kind),
          )
          .sort((a, b) => b.setAt.getTime() - a.setAt.getTime())
          .slice(0, limit),
      );
    },
    findStaffRole(authUserId) {
      return Promise.resolve(store.staff.find((row) => row.authUserId === authUserId));
    },
    findVendorStaff(authUserId) {
      return Promise.resolve(store.vendorStaff.filter((row) => row.authUserId === authUserId));
    },
    findVendorStatus(vendorId) {
      return Promise.resolve(store.vendorStatusCache.get(vendorId));
    },
    // The same rule as src/db.ts STAFF_SEEN_SQL (which pgTAP runs against Postgres).
    touchStaffSession(sessionId, authUserId, signedInAt, idleMinutes) {
      const at = now();
      const seen = store.staffSeen.get(sessionId);
      if (seen !== undefined && seen.authUserId !== authUserId) return Promise.resolve(false);
      const lastActivity = Math.max(
        seen?.lastSeenAt ?? Number.NEGATIVE_INFINITY,
        signedInAt.getTime(),
      );
      if (lastActivity < at - idleMinutes * 60_000) return Promise.resolve(false);
      store.staffSeen.set(sessionId, { authUserId, lastSeenAt: at });
      return Promise.resolve(true);
    },
    deleteIdleStaffSessions(idleMinutes, limit) {
      const cutoff = now() - idleMinutes * 60_000;
      const idle = [...store.staffSeen.entries()]
        .filter(([, row]) => row.lastSeenAt < cutoff)
        .sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)
        .slice(0, limit);
      for (const [id] of idle) store.staffSeen.delete(id);
      return Promise.resolve(idle.length);
    },
  };
  return store;
}

/** A live-session check that records its calls and answers as told (live by default). */
export interface FakeLiveSessions extends LiveSessionCheck {
  calls: { jwt: string; sub: string; sessionId: string }[];
  answer: "live" | "SESSION_INVALID" | "UNAVAILABLE";
}

export function fakeLiveSessions(): FakeLiveSessions {
  const fake: FakeLiveSessions = {
    calls: [],
    answer: "live",
    check({ jwt, sub, sessionId }) {
      fake.calls.push({ jwt, sub, sessionId });
      if (fake.answer === "live") return Promise.resolve();
      return Promise.reject(refuse(fake.answer));
    },
    cacheSize: () => 0,
  };
  return fake;
}

export async function sha256HexOf(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Stores a link under the hash of a fresh token and returns the token. */
export async function addLink(
  store: MemoryStore,
  overrides: Partial<LinkRow> = {},
): Promise<{
  token: string;
  link: LinkRow;
}> {
  const token = newLinkToken();
  const link: LinkRow = {
    id: uuidv7(),
    userId: uuidv7(),
    purpose: "pin_approve",
    refType: "order",
    refId: uuidv7(),
    amountCents: 4250,
    expiresAt: new Date(NOW + 10 * 60_000),
    usedAt: undefined,
    otpRequired: false,
    otpVerifiedAt: undefined,
    ...overrides,
  };
  store.links.push(link);
  store.linkHashes.set(link.id, await sha256HexOf(token));
  return { token, link };
}

export function block(
  overrides: Partial<BlockRow> & Pick<BlockRow, "kind" | "subjectId">,
): BlockRow {
  return {
    id: uuidv7(),
    subjectType: "user",
    setAt: new Date(NOW - 60 * 60_000),
    until: undefined,
    liftedAt: undefined,
    ...overrides,
  };
}

export function vendorStatuses(statuses: Record<string, VendorStatus>): VendorStatusSource & {
  asked: string[];
} {
  const asked: string[] = [];
  return {
    asked,
    get(vendorId) {
      asked.push(vendorId);
      return Promise.resolve(statuses[vendorId]);
    },
  };
}

export function captureLogs(): { lines: string[]; logger: (correlationId: string) => Logger } {
  const lines: string[] = [];
  return {
    lines,
    logger: (correlationId) =>
      createLogger({
        service: "auth-security-service",
        correlationId,
        sink: (line) => lines.push(line),
      }),
  };
}

/** The test double the brief allows (D-082 item 4): it keeps what it was asked to send, in memory. */
export interface FakeOtpSender extends OtpSender {
  ready: boolean;
  sent: {
    toE164: string;
    code: string;
    purpose: string;
    locale: string;
    idempotencyKey: string;
    correlationId: string;
  }[];
  fail: boolean;
}

export function fakeOtpSender(): FakeOtpSender {
  const sender: FakeOtpSender = {
    ready: true,
    sent: [],
    fail: false,
    send(message, correlationId) {
      if (sender.fail) return Promise.reject(new Error("send failed"));
      sender.sent.push({ ...message, correlationId });
      return Promise.resolve();
    },
  };
  return sender;
}

export const LINK_BASE_URL = "https://links.test/l/";

export interface TestDeps extends Deps {
  store: MemoryStore;
  liveSessions: FakeLiveSessions;
  jwks: FakeJwks;
  clock: Clock;
  key: SigningKey;
  logs: string[];
  pinStore: MemoryPinStore;
  hasher: FakeHasher;
  otpSender: FakeOtpSender;
  vendorActions: MemoryVendorStore;
  passkeys: MemoryPasskeyStore;
  emails: MemoryEmailStore;
}

export async function testDeps(
  options: {
    statuses?: Record<string, VendorStatus>;
    pin?: PinState;
    profile?: UserProfile;
    resetChecks?: ResetCheckSource;
  } = {},
): Promise<TestDeps> {
  const key = await newSigningKey();
  const jwks = fakeJwks([key.publicJwk]);
  const clock = fixedClock();
  const store = memoryStore(clock.now);
  const { lines, logger } = captureLogs();
  const pin = options.pin;
  const profile = options.profile;
  const passkeys = memoryPasskeyStore(
    clock.now,
    (linkId) => store.links.find((link) => link.id === linkId)?.purpose,
  );
  const emails = memoryEmailStore(clock.now);
  const pinStore = memoryPinStore(store, clock.now, passkeys, emails);
  const hasher = fakeHasher();
  return {
    vendorActions: memoryVendorStore(store, clock.now),
    passkeys,
    emails,
    // No notification-service binding by default: the emailed-code methods are UNAVAILABLE.
    emailSender: undefined,
    // Slice 6 part 3b-1: the setup page's email. No key, user-service or sender by default.
    setupEmails: memorySetupEmailStore(store, passkeys, emails, clock.now),
    emailHasher: undefined,
    emailAddresses: undefined,
    emailConfirmSender: undefined,
    webauthn: { rpId: RP_ID, origin: ORIGIN },
    pinStore,
    hasher,
    pinHasher: hasher,
    resetChecks: options.resetChecks ?? noResetChecks,
    pinSettings: SETTINGS_DEFAULTS,
    otpSettings: SETTINGS_DEFAULTS.otp,
    linkTtl: SETTINGS_DEFAULTS.linkTtl,
    otpHasher: otpHasherFrom("test-otp-pepper-not-real-0123456789abcdef"),
    otpSender: fakeOtpSender(),
    linkBaseUrl: LINK_BASE_URL,
    staffApprovalSettings: SETTINGS_DEFAULTS,
    key,
    jwks,
    clock,
    store,
    logs: lines,
    logger,
    verifier: verifierWith(jwks, clock),
    liveSessions: fakeLiveSessions(),
    vendorStatuses: vendorStatuses(options.statuses ?? {}),
    pinStates: pin === undefined ? noPinState : { get: () => Promise.resolve(pin) },
    profiles: profile === undefined ? noUserProfiles : { get: () => Promise.resolve(profile) },
    now: clock.now,
  };
}

export const meta = (): { correlationId: string } => ({ correlationId: uuidv7() });
