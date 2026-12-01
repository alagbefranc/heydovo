import type { ReactNode } from "react";

import { ANALYTICS_SCRIPT_ORIGIN } from "../lib/security-headers";

/** The beacon's script (Cloudflare Web Analytics, manual snippet). */
export const BEACON_SRC = `${ANALYTICS_SCRIPT_ORIGIN}/beacon.min.js`;

/** A site token is an opaque public id; anything else is a configuration mistake and renders nothing. */
const TOKEN_PATTERN = /^[A-Za-z0-9]{16,64}$/;

/**
 * Cloudflare Web Analytics, cookieless (apps/website/CLAUDE.md "Analytics"). OFF unless a public
 * site token is configured (src/config/site.ts WEB_ANALYTICS_TOKEN; none today). When on, the
 * script tag carries this request's nonce: with 'strict-dynamic', CSP level 3 browsers ignore the
 * host allowlist, so the nonce is what lets it run. Never rendered without a nonce.
 */
export function AnalyticsBeacon({
  token,
  nonce,
}: {
  token: string | null;
  nonce: string | null;
}): ReactNode {
  if (token === null || nonce === null || !TOKEN_PATTERN.test(token)) return null;
  return (
    <script
      defer
      src={BEACON_SRC}
      nonce={nonce}
      data-cf-beacon={JSON.stringify({ token, spa: false })}
    />
  );
}
