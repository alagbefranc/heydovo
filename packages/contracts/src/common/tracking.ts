/**
 * Courier tracking pages a customer may be sent to (D-153). delivery-service drops a tracking URL
 * whose host is not listed when it arrives, and the secure tracking page checks again before it
 * forwards, so a forged or changed provider URL can never make our link an open redirect.
 * Exact hosts only (no subdomains, no suffix match). `direct-order.uber.com` is the host staging's
 * Uber Direct deliveries carry (checked in staging delivery.deliveries, 2026-12-05). Hey Dovo
 * uses Uber Direct, not Uber Eats, so `www.ubereats.com` is not listed (owner, 2026-12-07, D-153
 * amendment); another host is added only with the owner's OK once a real delivery shows it.
 */
export const COURIER_TRACKING_HOSTS: ReadonlySet<string> = new Set(["direct-order.uber.com"]);

/** Printable ASCII only, no backslash. */
const PLAIN_URL = /^[\x21-\x5b\x5d-\x7e]{1,2048}$/;

/**
 * The literal authority must be a listed host as written (no percent-encoding, userinfo, extra
 * slashes or other port spelling), so every reader of the string, not only a WHATWG parser, sees
 * the same host the parse checked.
 */
const LITERAL_AUTHORITY = /^https:\/\/([a-z0-9.-]+)(?::443)?(?:[/?#]|$)/i;

/**
 * True only for an `https:` URL on a listed host, with no user name, password or port other than
 * the default. Anything that does not parse, or carries spaces, control or non-ASCII characters
 * (an IDN lookalike), or whose host is written in any other form, is refused. A caller forwards
 * to the string it checked, never to another.
 */
export function isCourierTrackingUrl(url: unknown): boolean {
  if (typeof url !== "string" || !PLAIN_URL.test(url)) return false;
  const literal = LITERAL_AUTHORITY.exec(url)?.[1]?.toLowerCase();
  if (literal === undefined || !COURIER_TRACKING_HOSTS.has(literal)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.port === "" &&
    COURIER_TRACKING_HOSTS.has(parsed.hostname)
  );
}
