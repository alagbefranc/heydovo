import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, admin-service), checked at start-up (rule 8). No secret:
 * its bindings (HYPERDRIVE, CONFIG_KV) carry no credential, and staff sessions are verified by
 * api-gateway, which passes the verified actor (docs/AUTH.md §6).
 */
export const Config = BaseEnv;
