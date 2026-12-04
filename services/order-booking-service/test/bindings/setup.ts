import { Settings, SETTINGS_KV_KEY } from "@heydovo/contracts";
import { env } from "cloudflare:workers";

/**
 * delivery-service reads admin-service's settings from its CONFIG_KV (the contract's key), as
 * admin-service publishes them; admin-service is not built, so the contract's defaults are
 * written there before the tests (vitest.bindings.config.ts shares the namespace).
 */
const kv = (env as unknown as Record<string, KVNamespace>)["DELIVERY_CONFIG_KV"];
if (kv === undefined)
  throw new Error("DELIVERY_CONFIG_KV is not bound (vitest.bindings.config.ts)");
await kv.put(SETTINGS_KV_KEY, JSON.stringify(Settings.parse({})));
