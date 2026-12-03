import { createAccessVerifier } from "./access";
import { GatewayEnv, hostsByApp, parseOrigins } from "./config";
import { createGateway } from "./gateway";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { AppError, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { createLogger } from "./lib/logger";
import { LIMITER_BINDINGS } from "./ratelimit";
import { refusal } from "./refusals";
import type { Limiters } from "./ratelimit";
import { BINDINGS, ROUTES } from "./routes";
import { createTurnstileVerifier } from "./turnstile";
import { createUpstream } from "./upstream";

/**
 * api-gateway (docs/BUILD_PLAN.md step 5): the single entry for the web apps that call the API
 * (secure-pages, vendor-portal, admin-portal). HTTP only; it exposes no RPC entrypoint. See
 * src/gateway.ts for the pipeline and services/api-gateway/CLAUDE.md for what it does and does not.
 */

/** Seams for tests: the outbound fetch (Turnstile, Access certs) and the clock. */
export interface GatewayOverrides {
  fetch?: typeof fetch;
  now?: () => number;
  /** Where log lines go (tests). */
  sink?: (line: string) => void;
}

type Handler = (request: Request) => Promise<Response>;

/**
 * Builds the gateway for one env. The env is checked on the first request (and then once per env
 * object): a bad one answers every request, `/health` included, with a generic 503.
 */
export function gatewayFromEnv(env: object, overrides: GatewayOverrides = {}): Handler {
  let built: Handler | undefined;
  return (request) => {
    if (built === undefined) {
      const correlationId = correlationIdFrom(request);
      try {
        const config = loadEnv(
          GatewayEnv,
          env,
          createLogger({ service: serviceNameOf(env), correlationId }),
        );
        const now = overrides.now ?? (() => Date.now());
        const outbound = overrides.fetch ?? ((input, init) => fetch(input, init));
        const bindings = env as Record<string, unknown>;
        const limiters = Object.fromEntries(
          Object.entries(LIMITER_BINDINGS).map(([rateClass, name]) => [rateClass, bindings[name]]),
        ) as unknown as Limiters;
        const origins = parseOrigins(config.ALLOWED_ORIGINS, config.ENVIRONMENT);
        built = createGateway({
          serviceName: config.SERVICE_NAME,
          environment: config.ENVIRONMENT,
          logLevel: config.LOG_LEVEL,
          allowedOrigins: origins,
          appHosts: hostsByApp(origins),
          routes: ROUTES,
          upstream: createUpstream(BINDINGS, bindings),
          access: createAccessVerifier({
            teamDomain: config.ACCESS_TEAM_DOMAIN,
            audience: config.ACCESS_AUD,
            fetch: outbound,
            now,
          }),
          turnstile: createTurnstileVerifier({
            secret: config.TURNSTILE_SECRET_KEY,
            environment: config.ENVIRONMENT,
            fetch: outbound,
          }),
          limiters,
          now,
          ...(overrides.sink === undefined ? {} : { sink: overrides.sink }),
        });
      } catch (error) {
        // Anything that stops the gateway being built refuses as a bad env does: a generic 503.
        if (!(error instanceof AppError)) {
          createLogger({ service: serviceNameOf(env), correlationId }).error(
            "gateway could not be built; refusing to serve",
            { error },
          );
        }
        const refused = error instanceof AppError ? error : refusal("UNAVAILABLE");
        const { status, body } = toErrorBody(refused, correlationId);
        return Promise.resolve(json(body, status, correlationId));
      }
    }
    return built(request);
  };
}

const gateways = new WeakMap<object, Handler>();

export default {
  fetch(request, env): Promise<Response> {
    let gateway = gateways.get(env);
    if (gateway === undefined) {
      gateway = gatewayFromEnv(env);
      gateways.set(env, gateway);
    }
    return gateway(request);
  },
} satisfies ExportedHandler<Env>;
