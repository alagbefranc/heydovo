import type { WebRoute } from "@heydovo/contracts";

import { refusal } from "./refusals";

/**
 * Rate limits by the route's class (packages/contracts `WebRoute.rateLimit`, D-023), with the
 * Workers rate limiting binding: one binding per class, each with its own limit and period, set in
 * wrangler.jsonc. Each request is counted per route:
 * - per client IP, before anything else runs, so a flood never reaches auth-security. The IP is
 *   `CF-Connecting-IP`, trusted only when the request came through Cloudflare's edge (`request.cf`
 *   is set); an IPv6 address counts as its /64, since one client holds a whole /64. A request with
 *   no edge IP (an app's server over a service binding that does not forward the browser's request)
 *   is not counted per IP at all, rather than in one bucket every such caller would share;
 * - per verified subject once the proof is checked: the link's user, the vendor or staff member's
 *   sign-in, or, for sign-up (`signup`), a hash of the applicant's email (strict per IP and per
 *   email; the address itself is never a key).
 * `strict` is for auth, PIN, OTP and payment routes; the contracts mark each route. Cloudflare's
 * WAF rate limits sit in front as the coarse per-IP backstop (docs/SECURITY.md rule 4). A limiter
 * that fails refuses the request (fail closed).
 */

export type RateClass = WebRoute["rateLimit"];

export const LIMITER_BINDINGS: Readonly<Record<RateClass, string>> = {
  standard: "RATE_LIMIT_STANDARD",
  strict: "RATE_LIMIT_STRICT",
  signup: "RATE_LIMIT_SIGNUP",
};

export type Limiters = Readonly<Record<RateClass, RateLimit>>;

/** How long a client should wait after a 429: the longest period a limiter binding can have. */
export const RETRY_AFTER_S = "60";

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HEXTET = /^[0-9a-f]{1,4}$/;

/** An IPv6 address's first four groups (its /64), or undefined when it is not a valid address. */
function ipv6Prefix(ip: string): string | undefined {
  let text = ip.toLowerCase();
  let tailGroups = 0;
  const lastColon = text.lastIndexOf(":");
  // An embedded IPv4 tail (`::ffff:192.0.2.1`) takes two groups.
  if (text.slice(lastColon + 1).includes(".")) {
    if (!IPV4.test(text.slice(lastColon + 1))) return undefined;
    text = text.slice(0, lastColon + 1) + "0";
    tailGroups = 1;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] === "" ? [] : (halves[0] ?? "").split(":");
  const tail = halves.length === 2 ? (halves[1] === "" ? [] : (halves[1] ?? "").split(":")) : [];
  const given = head.length + tail.length + tailGroups;
  if (halves.length === 1 ? given !== 8 : given > 7) return undefined;
  if (![...head, ...tail].every((group) => HEXTET.test(group))) return undefined;
  const groups = [...head, ...Array<string>(8 - given).fill("0"), ...tail];
  return groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":");
}

/**
 * The rate-limit key for the client's IP, or undefined when the request did not come through
 * Cloudflare's edge or carries no valid IP: then it is not counted per IP.
 */
export function clientIpKey(request: Request): string | undefined {
  const given = trustedClientIp(request);
  if (given === undefined) return undefined;
  // An IPv4-mapped address (`::ffff:a.b.c.d`) is that IPv4 client: one key, not a /64.
  const mapped = /^::ffff:(.+)$/i.exec(given)?.[1];
  const ip = mapped !== undefined && IPV4.test(mapped) ? mapped : given;
  return IPV4.test(ip) ? ip : `${ipv6Prefix(ip) ?? ""}::/64`;
}

/** The client's IP when Cloudflare's edge vouches for it (`request.cf` set), else undefined. */
export function trustedClientIp(request: Request): string | undefined {
  if ((request as { cf?: unknown }).cf === undefined) return undefined;
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  if (ip === undefined || ip.length > 45) return undefined;
  if (IPV4.test(ip)) return ip;
  return ip.includes(":") && ipv6Prefix(ip) !== undefined ? ip : undefined;
}

export async function enforce(limiter: RateLimit, key: string): Promise<void> {
  let allowed: boolean;
  try {
    allowed = (await limiter.limit({ key })).success;
  } catch {
    throw refusal("UNAVAILABLE");
  }
  if (!allowed) throw refusal("RATE_LIMITED");
}

export const ipKey = (routeId: string, ipKeyPart: string): string => `${routeId}|ip|${ipKeyPart}`;

export const subjectKey = (routeId: string, subject: string): string => `${routeId}|sub|${subject}`;

/** SHA-256 of a lower-cased, trimmed email, in hex: the sign-up limit's key, never the address. */
export async function emailKey(email: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(email.trim().toLowerCase()),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
