import { WorkerEntrypoint } from "cloudflare:workers";

import { Config } from "./config";
import { defaultSettings, noTaxRates, noVault } from "./deps";
import type { Clients, Deps } from "./deps";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import type { Store } from "./store";

/**
 * order-booking-service, step 13: product orders from draft to completion, vendor actions, the
 * courier and over-cap rules, cancellations and refunds (CLAUDE.md, "Built (step 13)").
 *
 * One named entrypoint per caller, each exposing only that caller's methods (packages/contracts
 * `callers`, and `web` for api-gateway), built by composition. shortcut: nothing binds them yet;
 * the services this one calls are not merged and the Postgres store is not built, so a deployed
 * Worker answers every method with UNAVAILABLE (the stand-ins below fail closed). The tests run
 * the same handlers against typed fakes and the in-memory store.
 */

const notYet = (what: string) => () => Promise.reject(new Error(`${what} is not built yet`));
const offline = new Proxy({}, { get: () => notYet("this service binding") });
const noStore: Store = { tx: notYet("the Postgres store") };
/** The store the Worker runs on: the stand-in until the Postgres store is built. */
const STORE: Store = noStore;
let toldNoStore = false;

const handlersCache = new WeakMap<object, Handlers>();

function handlersFor(env: Env): Handlers {
  const cached = handlersCache.get(env);
  if (cached !== undefined) return cached;
  const config = loadEnv(
    Config,
    env,
    createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }),
  );
  const deps: Deps = {
    store: STORE,
    now: () => Date.now(),
    logger: (correlationId) =>
      createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL }),
    clients: {
      wallet: offline,
      auth: offline,
      catalogue: offline,
      delivery: offline,
      vendors: offline,
      users: offline,
    } as unknown as Clients,
    vault: noVault,
    settings: defaultSettings,
    taxRates: noTaxRates,
  };
  const handlers = createHandlers(deps);
  handlersCache.set(env, handlers);
  return handlers;
}

type Call = (input: unknown, meta: unknown) => Promise<unknown>;
const h = (env: Env) => handlersFor(env) as unknown as Record<string, Call>;

/** agent-orchestrator: the customer's order tools and the vendor tools (text doors). */
export class AgentApi extends WorkerEntrypoint<Env> {
  createDraft(i: unknown, m: unknown) {
    return h(this.env)["createDraft"]?.(i, m);
  }
  updateDraft(i: unknown, m: unknown) {
    return h(this.env)["updateDraft"]?.(i, m);
  }
  requestConfirmation(i: unknown, m: unknown) {
    return h(this.env)["requestConfirmation"]?.(i, m);
  }
  getStatus(i: unknown, m: unknown) {
    return h(this.env)["getStatus"]?.(i, m);
  }
  cancel(i: unknown, m: unknown) {
    return handlersFor(this.env).cancelAs(["user"])(i, m);
  }
  switchFulfilment(i: unknown, m: unknown) {
    return h(this.env)["switchFulfilment"]?.(i, m);
  }
  chooseOverCapOption(i: unknown, m: unknown) {
    return h(this.env)["chooseOverCapOption"]?.(i, m);
  }
  requestExtraConfirmation(i: unknown, m: unknown) {
    return h(this.env)["requestExtraConfirmation"]?.(i, m);
  }
  accept(i: unknown, m: unknown) {
    return h(this.env)["accept"]?.(i, m);
  }
  decline(i: unknown, m: unknown) {
    return h(this.env)["decline"]?.(i, m);
  }
  proposeSubstitution(i: unknown, m: unknown) {
    return h(this.env)["proposeSubstitution"]?.(i, m);
  }
  markReady(i: unknown, m: unknown) {
    return h(this.env)["markReady"]?.(i, m);
  }
  verifyPickupCode(i: unknown, m: unknown) {
    return h(this.env)["verifyPickupCode"]?.(i, m);
  }
}

/** mcp-connector-service (Meta Muse): the customer's order tools only, never a vendor action. */
export class McpApi extends WorkerEntrypoint<Env> {
  createDraft(i: unknown, m: unknown) {
    return h(this.env)["createDraft"]?.(i, m);
  }
  updateDraft(i: unknown, m: unknown) {
    return h(this.env)["updateDraft"]?.(i, m);
  }
  requestConfirmation(i: unknown, m: unknown) {
    return h(this.env)["requestConfirmation"]?.(i, m);
  }
  getStatus(i: unknown, m: unknown) {
    return h(this.env)["getStatus"]?.(i, m);
  }
  cancel(i: unknown, m: unknown) {
    return handlersFor(this.env).cancelAs(["user"])(i, m);
  }
  switchFulfilment(i: unknown, m: unknown) {
    return h(this.env)["switchFulfilment"]?.(i, m);
  }
  chooseOverCapOption(i: unknown, m: unknown) {
    return h(this.env)["chooseOverCapOption"]?.(i, m);
  }
  requestExtraConfirmation(i: unknown, m: unknown) {
    return h(this.env)["requestExtraConfirmation"]?.(i, m);
  }
}

/** admin-service: read an order and cancel it. */
export class AdminApi extends WorkerEntrypoint<Env> {
  getStatus(i: unknown, m: unknown) {
    return h(this.env)["getStatus"]?.(i, m);
  }
  cancel(i: unknown, m: unknown) {
    return handlersFor(this.env).cancelAs(["staff"])(i, m);
  }
}

/** api-gateway: the vendor portal's actions and list, and the tracking page's status. */
export class WebApi extends WorkerEntrypoint<Env> {
  getStatus(i: unknown, m: unknown) {
    return h(this.env)["getStatus"]?.(i, m);
  }
  accept(i: unknown, m: unknown) {
    return h(this.env)["accept"]?.(i, m);
  }
  decline(i: unknown, m: unknown) {
    return h(this.env)["decline"]?.(i, m);
  }
  proposeSubstitution(i: unknown, m: unknown) {
    return h(this.env)["proposeSubstitution"]?.(i, m);
  }
  markReady(i: unknown, m: unknown) {
    return h(this.env)["markReady"]?.(i, m);
  }
  verifyPickupCode(i: unknown, m: unknown) {
    return h(this.env)["verifyPickupCode"]?.(i, m);
  }
  listVendorOrders(i: unknown, m: unknown) {
    return h(this.env)["listVendorOrders"]?.(i, m);
  }
}

export default {
  fetch(request, env): Response {
    const correlationId = correlationIdFrom(request);
    let log = createLogger({ service: serviceNameOf(env), correlationId });
    try {
      const config = loadEnv(Config, env, log);
      log = createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
      const { pathname } = new URL(request.url);
      if (pathname !== "/health") throw notFound();
      if (request.method !== "GET") throw methodNotAllowed();
      return json(
        { status: "ok", service: config.SERVICE_NAME, environment: config.ENVIRONMENT },
        200,
        correlationId,
      );
    } catch (error) {
      const { status, body } = toErrorBody(error, correlationId);
      if (status >= 500) log.error("request failed", { error });
      return json(body, status, correlationId);
    }
  },

  /** The minute's sweep: timeouts, pending courier bookings and wallet steps (src/jobs.ts). */
  async scheduled(_controller, env): Promise<void> {
    if (STORE === noStore) {
      // Nothing to sweep without the store: said once per isolate, not thrown every minute.
      if (!toldNoStore) {
        toldNoStore = true;
        createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }).warn(
          "sweep skipped: the Postgres store is not built yet",
        );
      }
      return;
    }
    await handlersFor(env).runDue(uuidv7());
  },
} satisfies ExportedHandler<Env>;
