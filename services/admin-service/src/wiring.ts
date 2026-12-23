import { SETTINGS_KV_KEY } from "@heydovo/contracts";

import { Config } from "./config";
import { hyperdriveConnect, postgresStore } from "./db";
import type { Deps } from "./deps";
import { loadEnv, serviceNameOf } from "./lib/env";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";

const cache = new WeakMap<object, Deps>();

/** What the logic runs on, from this Worker's own bindings, once per isolate. */
export function depsFor(env: Env): Deps {
  const cached = cache.get(env);
  if (cached !== undefined) return cached;
  const config = loadEnv(
    Config,
    env,
    createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }),
  );
  const logger: Deps["logger"] = (correlationId) =>
    createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
  const deps: Deps = {
    store: postgresStore(hyperdriveConnect(env.HYPERDRIVE, logger(uuidv7()))),
    now: () => Date.now(),
    logger,
    cache: {
      get: () => env.CONFIG_KV.get(SETTINGS_KV_KEY),
      put: (value) => env.CONFIG_KV.put(SETTINGS_KV_KEY, value),
    },
  };
  cache.set(env, deps);
  return deps;
}
