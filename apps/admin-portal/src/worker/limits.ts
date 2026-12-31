/**
 * Workers rate limiting as this Worker uses it. A binding counts one key for a minute at most, in
 * each Cloudflare location by itself and only about right: it slows a guesser down, and is not a
 * count that holds for an hour or a day. A limiter that is missing or fails refuses.
 */

/** A Workers rate limiting binding. */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Undefined when the limiter lets the request through; a refusal code otherwise. */
export async function limited(
  limiter: RateLimit | undefined,
  key: string,
): Promise<"RATE_LIMITED" | "UNAVAILABLE" | undefined> {
  if (limiter === undefined) return "UNAVAILABLE";
  try {
    return (await limiter.limit({ key })).success ? undefined : "RATE_LIMITED";
  } catch {
    return "UNAVAILABLE";
  }
}

/**
 * The limit per client IP. A request Cloudflare's edge did not vouch for has no IP and is not
 * counted (it can only come from another Worker of ours, and none binds this one).
 */
export async function ipLimited(
  limiter: RateLimit | undefined,
  request: Request,
): Promise<"RATE_LIMITED" | "UNAVAILABLE" | undefined> {
  if (limiter === undefined) return "UNAVAILABLE";
  const ip = clientIpKey(request);
  return ip === undefined ? undefined : limited(limiter, ip);
}

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/**
 * The client's IP as a rate-limit key, when Cloudflare's edge vouches for it (`request.cf` set):
 * an IPv4 address as is, an IPv6 one by its /64 (one subscriber's whole range).
 */
export function clientIpKey(request: Request): string | undefined {
  if ((request as { cf?: unknown }).cf === undefined) return undefined;
  let ip = request.headers.get("cf-connecting-ip")?.trim().toLowerCase() ?? "";
  if (ip === "" || ip.length > 45) return undefined;
  const mapped = /^::ffff:(.+)$/.exec(ip)?.[1];
  if (mapped !== undefined && IPV4.test(mapped)) ip = mapped;
  if (IPV4.test(ip)) return `ip|${ip}`;
  const halves = ip.split("::");
  if (halves.length > 2 || ip.includes(".")) return undefined;
  const head = halves[0] === undefined || halves[0] === "" ? [] : halves[0].split(":");
  const tail = halves[1] === undefined || halves[1] === "" ? [] : halves[1].split(":");
  const zeros = 8 - head.length - tail.length;
  if (halves.length === 1 ? zeros !== 0 : zeros < 1) return undefined;
  const groups = [...head, ...Array<string>(zeros).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return `ip|${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
