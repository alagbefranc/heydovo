import type { EndpointName } from "./api";

/**
 * The Vault page's own flag (D-156 owner amendment 2026-12-07, item 4): `VAULT_PAGE_ENABLED`, a
 * plain Wrangler var, on only when exactly "true". Off by default: the top level of wrangler.jsonc
 * says "false" and only staging says "true"; the e2e server turns it on for itself with `--var`
 * (package.json `e2e:serve`). Production has no block yet, so it is off there.
 *
 * Off, this Worker answers the Vault's own routes 404 before api-gateway, and a Vault link shows
 * "isn't available right now" with no PIN asked. That closes the routes on this origin only:
 * api-gateway is reached through this Worker today, but once it has its own hostname
 * (`api.heydovo.com` in production) the routes are reachable there whatever this flag says
 * (docs/PENDING.md). The approve page's `listCards` is never gated: approving an order with a
 * saved card is order-booking's flag (`VAULT_ENABLED`, step 6), not this one.
 */
export function vaultPageEnabled(env: { VAULT_PAGE_ENABLED?: unknown }): boolean {
  return env.VAULT_PAGE_ENABLED === "true";
}

/** The Vault page's routes (src/lib/api.ts ENDPOINTS): closed at the Worker while the flag is off. */
export const VAULT_PAGE_ROUTES = [
  "verifyVaultPin",
  "getVault",
  "startCardSetup",
  "setDefaultCard",
  "removeCard",
] as const satisfies readonly EndpointName[];

/**
 * The request header the Worker sets on every page request, "on" or "off", for the page to read
 * (src/app/[token]/page.tsx). Always overwritten on page requests, so a value the browser sends
 * there is never used (on API calls it is passed to the gateway unchanged, which never reads it);
 * it only chooses what the page shows, since the routes are closed at the Worker either way.
 */
export const VAULT_PAGE_HEADER = "x-heydovo-vault-page";

/** What the page makes of that header: on only for exactly "on"; absent (`next dev`) is off. */
export function vaultPageFromHeader(value: string | null): boolean {
  return value === "on";
}
