import { hex } from "./bytes";

/**
 * UUID v7 (RFC 9562): 48-bit Unix time in milliseconds, then random bits.
 * Ids sort by creation time, which keeps database indexes compact.
 */
export function uuidv7(now: number = Date.now()): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  // 48-bit big-endian timestamp. Division instead of bit shifts: shifts are 32-bit in JS.
  let ms = now;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }

  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70; // version 7
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // RFC 9562 variant

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The same text within the same `within` (a v7 id) gives the same id, always: v7, the only kind the
 * contracts take, with the moment of `within` and a SHA-256 where the random bits would be.
 */
export async function uuidOf(within: string, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${within} ${text}`);
  const hash = hex(await crypto.subtle.digest("SHA-256", bytes));
  const variant = ((parseInt(hash.charAt(3), 16) & 0x3) | 0x8).toString(16);
  return `${within.slice(0, 13)}-7${hash.slice(0, 3)}-${variant}${hash.slice(4, 7)}-${hash.slice(7, 19)}`;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

const ANY_CASE = new RegExp(UUID_PATTERN.source, "i");

/**
 * The same value with every id in it in lower case, as the database writes them: the contract
 * takes either case, and one id must never read as two.
 */
export function lowerIds<T>(value: T): T {
  if (typeof value === "string") {
    return (ANY_CASE.test(value) ? value.toLowerCase() : value) as T;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(lowerIds) as T;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [key, lowerIds(inner as unknown)]),
  ) as T;
}
