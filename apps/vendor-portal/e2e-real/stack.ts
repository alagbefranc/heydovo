import { createHmac } from "node:crypto";

import type { BrowserContext } from "@playwright/test";

/** Must match playwright.real.config.ts and package.json's `e2e:real:serve`. */
export const REAL_PORT = 8790;

/**
 * A client address of its own for one test (10.x.y.z from its id). The portal limits `/auth/*` per
 * client IP (`CF-Connecting-IP`, D-167); local Wrangler keeps that header when a request carries
 * one (at Cloudflare's edge the edge sets it), so every test is its own client instead of all of
 * them sharing 127.0.0.1's 30 a minute.
 */
export async function asOwnClient(context: BrowserContext, testId: string): Promise<void> {
  const ip = clientIp(testId);
  // Only on requests to the portal: Turnstile's own requests must go out untouched.
  await context.route(`http://localhost:${String(REAL_PORT)}/**`, (route) =>
    route.continue({ headers: { ...route.request().headers(), "cf-connecting-ip": ip } }),
  );
}

/** A made-up 10.x client IP, the same for the same key. */
function clientIp(key: string): string {
  let h = 7;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `10.${String((h >>> 16) & 255)}.${String((h >>> 8) & 255)}.${String(h & 255)}`;
}

/** A TOTP code (RFC 6238: HMAC-SHA1, 30 s, 6 digits) for a base32 secret, as an authenticator app makes it. */
export function totp(secret: string, at: number = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret.replace(/=+$/, "").toUpperCase()) {
    const v = alphabet.indexOf(ch);
    if (v < 0) throw new Error("not base32");
    bits += v.toString(2).padStart(5, "0");
  }
  const bytes = Buffer.alloc(Math.floor(bits.length / 8));
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const mac = createHmac("sha1", bytes).update(counter).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const value = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(value).padStart(6, "0");
}

export interface Person {
  email: string;
  password: string;
  /** The authenticator's base32 secret, or undefined for a person with none. */
  secret: string | undefined;
  userId: string;
  vendorId: string;
  /** The store's first location, for a seeded store. */
  locationId?: string;
}

/** `name=value` pairs from Set-Cookie headers, as a Cookie header. */
function cookieHeader(res: Response, previous = ""): string {
  const jar = new Map(
    previous
      .split("; ")
      .filter((p) => p.includes("="))
      .map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)] as const),
  );
  for (const line of res.headers.getSetCookie()) {
    const [pair = ""] = line.split(";");
    const name = pair.slice(0, pair.indexOf("="));
    const value = pair.slice(pair.indexOf("=") + 1);
    if (/Max-Age=0/i.test(line)) jar.delete(name);
    else jar.set(name, value);
  }
  return [...jar].map(([n, v]) => `${n}=${v}`).join("; ");
}

/**
 * Sign in through the portal's own routes, as the page does (Turnstile's always-pass test token:
 * Supabase Auth here checks it with Cloudflare's always-pass secret). Returns the Cookie header.
 */
export async function signInByApi(origin: string, person: Person): Promise<string> {
  // Each person signs in as their own client: quick sign-ins would share 127.0.0.1's 30 a minute.
  const headers = {
    origin,
    "content-type": "application/json",
    "cf-connecting-ip": clientIp(person.email),
  };
  const first = await fetch(`${origin}/auth/sign-in`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      email: person.email,
      password: person.password,
      turnstileToken: "XXXX.DUMMY.TOKEN.XXXX",
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!first.ok) throw new Error(`sign-in answered ${String(first.status)} ${await first.text()}`);
  if (person.secret === undefined) throw new Error("no authenticator");
  const pending = cookieHeader(first);
  const second = await fetch(`${origin}/auth/verify`, {
    method: "POST",
    headers: { ...headers, cookie: pending },
    body: JSON.stringify({ code: totp(person.secret) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!second.ok)
    throw new Error(`verify answered ${String(second.status)} ${await second.text()}`);
  return cookieHeader(second, pending);
}

/** Signed in through the portal's own routes, then the session cookies put in the browser. */
export async function signedIn(context: BrowserContext, person: Person): Promise<void> {
  const origin = `http://localhost:${String(REAL_PORT)}`;
  const header = await signInByApi(origin, person);
  await context.addCookies(
    header.split("; ").map((pair) => {
      const at = pair.indexOf("=");
      return {
        name: pair.slice(0, at),
        value: pair.slice(at + 1),
        // Chromium refuses a __Host- cookie given by url; by domain and path "/" it takes it.
        domain: "localhost",
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "Strict" as const,
      };
    }),
  );
}

/**
 * wrangler dev's rate limiter counts in whole clock minutes (miniflare's epoch), so a test
 * that fills one must not straddle two: with under 25 s left, wait for the next minute.
 */
export async function earlyInTheMinute(): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 25_000) await new Promise((resolve) => setTimeout(resolve, left + 200));
}
