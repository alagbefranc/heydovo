import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";

import { correlationIdFrom } from "./lib/correlation";
import { BaseEnv, loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { createLogger } from "./lib/logger";
import { parseInput } from "./lib/validate";

/**
 * Worker template. Copy this folder to start a service (docs/BUILD_PLAN.md).
 *
 * Shape every service follows:
 * - The default export handles HTTP only (`fetch`) and has no RPC methods.
 * - Other Workers call a named `WorkerEntrypoint` over a service binding. Give each calling
 *   Worker its own entrypoint class that exposes only the methods that caller may use, and build
 *   them by composition: RPC exposes inherited methods, so never extend another caller's class.
 * - Validate every input with zod, log through the structured logger, carry the correlationId.
 * - Check the environment before serving anything (docs/ENV.md rule 8): a request or RPC call on a
 *   Worker with a missing or malformed variable gets a generic 503, and the log names the variable.
 */

/** This Worker's environment. A service extends it: `BaseEnv.extend({ STRIPE_SECRET_KEY: ... })`. */
const Config = BaseEnv;

const PingInput = z.object({
  correlationId: z.uuid(),
  message: z.string().min(1).max(200),
});

export interface PingOutput {
  service: string;
  echo: string;
}

/** Example internal API. Replace `ping` with the service's real RPC methods. */
export class InternalApi extends WorkerEntrypoint<Env> {
  ping(input: unknown): PingOutput {
    const { correlationId, message } = parseInput(PingInput, input);
    const config = loadEnv(
      Config,
      this.env,
      createLogger({ service: serviceNameOf(this.env), correlationId }),
    );
    const log = createLogger({
      service: config.SERVICE_NAME,
      correlationId,
      level: config.LOG_LEVEL,
    });
    log.info("ping received");
    return { service: config.SERVICE_NAME, echo: message };
  }
}

interface RouteResult {
  status: number;
  body: unknown;
}

function route(request: Request, config: BaseEnv): RouteResult {
  const { pathname } = new URL(request.url);
  if (pathname === "/health") {
    if (request.method !== "GET") throw methodNotAllowed();
    return {
      status: 200,
      body: { status: "ok", service: config.SERVICE_NAME, environment: config.ENVIRONMENT },
    };
  }
  throw notFound();
}

export default {
  fetch(request, env): Response {
    const correlationId = correlationIdFrom(request);
    let log = createLogger({ service: serviceNameOf(env), correlationId });
    try {
      const config = loadEnv(Config, env, log);
      log = createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
      const { status, body } = route(request, config);
      return json(body, status, correlationId);
    } catch (error) {
      const { status, body } = toErrorBody(error, correlationId);
      if (status >= 500) log.error("request failed", { error });
      return json(body, status, correlationId);
    }
  },
} satisfies ExportedHandler<Env>;
