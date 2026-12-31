import { createHmac, createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

import type { BrowserContext, Page, Request } from "@playwright/test";
import { expect } from "@playwright/test";

import { WORDS } from "../src/lib/words";
import type { Person } from "./db";

/** What the tests share: the two locks as a browser meets them, and signing in. */

export const REAL_PORT = 8860;
export const ORIGIN = `http://localhost:${String(REAL_PORT)}`;

/** The Access team and application api-gateway's committed local configuration names. */
export const ACCESS_TEAM = "https://heydovo-local.cloudflareaccess.com";
const ACCESS_AUD = "0".repeat(64);
export const ACCESS_KID = "e2e-access-key";
export const ACCESS_HEADER = "cf-access-jwt-assertion";

const seconds = (): number => Math.floor(Date.now() / 1000);
const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * The header Cloudflare Access puts on a request once Google has let the person in: a JWT signed
 * with the key the stand-in publishes, unless `key` is another one. `claims` changes what it says.
 */
export function accessToken(email: string, claims: object = {}, key?: string): string {
  const pem = key ?? process.env["E2E_REAL_ACCESS_KEY"];
  if (pem === undefined) throw new Error("no Access key");
  const at = seconds();
  const body = `${part({ alg: "RS256", typ: "JWT", kid: ACCESS_KID })}.${part({
    ...{
      iss: ACCESS_TEAM,
      aud: [ACCESS_AUD],
      sub: "e2e",
      email,
      iat: at,
      nbf: at,
      exp: at + 3_600,
    },
    ...claims,
  })}`;
  return `${body}.${sign("sha256", Buffer.from(body), createPrivateKey(pem)).toString("base64url")}`;
}

/** A made-up 10.x client address, the same for the same key. */
function clientIp(key: string): string {
  let h = 7;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `10.${String((h >>> 16) & 255)}.${String((h >>> 8) & 255)}.${String(h & 255)}`;
}

export interface Visitor {
  /** What Access says of them now; undefined: the request never went through Access. */
  access: string | undefined;
  headers: (request: Request) => Record<string, string>;
}

/**
 * The browser as Cloudflare would pass its requests on: an address of its own (the portal counts
 * by it) and Access's header, on requests to the portal only.
 */
export async function visit(
  context: BrowserContext,
  testId: string,
  email: string,
): Promise<Visitor> {
  const visitor: Visitor = {
    access: accessToken(email),
    headers: (request) => ({
      ...request.headers(),
      "cf-connecting-ip": clientIp(testId),
      ...(visitor.access === undefined ? {} : { [ACCESS_HEADER]: visitor.access }),
    }),
  };
  await context.route(`${ORIGIN}/**`, (route) =>
    route.continue({ headers: visitor.headers(route.request()) }),
  );
  return visitor;
}

/** A TOTP code (RFC 6238) for a base32 secret, as an authenticator app makes it. */
export function totp(secret: string, at: number = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = Array.from(secret.replace(/=+$/, "").toUpperCase())
    .map((ch) => alphabet.indexOf(ch).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** A code that is not this secret's, now or a step to either side. */
export function wrongCode(secret: string): string {
  const near = [-30_000, 0, 30_000, 60_000].map((step) => totp(secret, Date.now() + step));
  return ["111111", "222222", "333333", "444444", "555555"].find((c) => !near.includes(c)) ?? "";
}

export type Jar = Record<string, string>;

export interface Answered {
  status: number;
  code: string | undefined;
  body: Record<string, unknown>;
  /** The cookies after it: the ones sent, with the answer's changes. */
  jar: Jar;
}

/** One call to the portal's own routes, as a page (or whoever holds its cookies) would make it. */
export async function call(
  path: string,
  body: object,
  {
    jar = {},
    ip,
    access,
    origin = ORIGIN,
  }: {
    jar?: Jar;
    ip: string;
    access?: string | undefined;
    origin?: string;
  },
): Promise<Answered> {
  const res = await fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      "cf-connecting-ip": clientIp(ip),
      cookie: Object.entries(jar)
        .map(([name, value]) => `${name}=${value}`)
        .join("; "),
      ...(access === undefined ? {} : { [ACCESS_HEADER]: access }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const after = { ...jar };
  for (const line of res.headers.getSetCookie()) {
    const [pair = ""] = line.split(";");
    const at = pair.indexOf("=");
    if (/Max-Age=0/i.test(line)) Reflect.deleteProperty(after, pair.slice(0, at));
    else after[pair.slice(0, at)] = pair.slice(at + 1);
  }
  const answer = (await res.json()) as Record<string, unknown>;
  const error = answer["error"] as { code?: string } | undefined;
  return { status: res.status, code: error?.code, body: answer, jar: after };
}

/** The password step's call, with the token Turnstile's test key gives. */
export const givePassword = ({ email, password }: Person, jar: Jar = {}): Promise<Answered> =>
  call(
    "/auth/sign-in",
    { email, password, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" },
    { jar, ip: email },
  );

/** The password step, on a browser that may have cookies already: the cookies it leaves. */
export async function passwordStep(person: Person, jar: Jar = {}): Promise<Jar> {
  const first = await givePassword(person, jar);
  if (first.status !== 200) throw new Error(`the password step answered ${String(first.code)}`);
  return first.jar;
}

/** Password and code: the session's cookies. The staff check has not been asked yet. */
export async function signInByApi(person: Person): Promise<Jar> {
  const second = await call(
    "/auth/verify",
    { code: totp(person.secret ?? "") },
    { jar: await passwordStep(person), ip: person.email },
  );
  if (second.status !== 200) throw new Error(`the code step answered ${String(second.code)}`);
  return second.jar;
}

export const putCookies = (context: BrowserContext, jar: Jar): Promise<void> =>
  context.addCookies(
    Object.entries(jar).map(([name, value]) => ({
      ...{ name, value },
      ...{ domain: "localhost", path: "/", httpOnly: true, secure: true },
      sameSite: "Strict" as const,
    })),
  );

/** Signed in through the portal's own routes, and Home open. */
export async function openHome(page: Page, person: Person): Promise<Jar> {
  const jar = await signInByApi(person);
  await putCookies(page.context(), jar);
  await page.goto("/");
  await expect(home(page)).toBeVisible({ timeout: 30_000 });
  return jar;
}

export const home = (page: Page) => page.getByRole("heading", { level: 2, name: WORDS.emptyTitle });

/** Presses Sign out, in the menu on the left or behind More on a phone. */
export async function pressSignOut(page: Page): Promise<void> {
  if ((page.viewportSize()?.width ?? 0) < 768)
    await page.getByRole("button", { name: WORDS.more, exact: true }).click();
  await page.getByRole("button", { name: WORDS.signOut, exact: true }).click();
}

/** The session id (`session_id`) of an access token. */
export function sessionOf(accessJwt: string | undefined): string {
  const claims = JSON.parse(
    Buffer.from((accessJwt ?? "").split(".")[1] ?? "", "base64url").toString(),
  ) as { session_id: string };
  return claims.session_id;
}

/** Every line the three Workers have printed so far. */
export const printed = (): string => readFileSync(process.env["E2E_REAL_PRINTED"] ?? "", "utf8");

/** Miniflare's limiter counts whole clock minutes: a test that fills one must not straddle two. */
export async function earlyInTheMinute(needS = 25): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < needS * 1000) await nextMinute();
}

export const nextMinute = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 60_200 - (Date.now() % 60_000)));
