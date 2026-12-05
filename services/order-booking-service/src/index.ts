import {
  authSecurityMethods,
  catalogueQuotesMethods,
  deliveryServiceMethods,
  userServiceMethods,
  vendorServiceMethods,
} from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import { WorkerEntrypoint } from "cloudflare:workers";

import { Config } from "./config";
import { hyperdriveConnect, postgresStore } from "./db";
import { CLIENT_METHODS, defaultSettings, noTaxRates, noVault, pickupStoreContact } from "./deps";
import type { Clients, Deps } from "./deps";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import { unconfirmedTaxRates } from "./tax";

/**
 * order-booking-service, step 13: product orders from draft to completion, vendor actions, the
 * courier and over-cap rules, cancellations and refunds (CLAUDE.md, "Built (step 13)").
 *
 * One named entrypoint per caller, each exposing only that caller's methods (packages/contracts
 * `callers`, and `web` for api-gateway), built by composition. Nothing binds them yet.
 * The Worker runs on the Postgres store (src/db.ts, through Hyperdrive as svc_orders_app) and calls
 * delivery-service, auth-security-service, vendor-service and user-service (each one's
 * OrderBookingApi but delivery's) and catalogue-quotes-service's OrderBookingApi through their
 * service bindings (wrangler.jsonc). shortcut: wallet-payments is not bound, so a call to it fails
 * closed with UNAVAILABLE through the stand-in below; so does pricing in production, until the
 * accountant confirms the tax rates (`noTaxRates`; staging and local use TAX_RATES_UNCONFIRMED, D-138).
 */

const notYet = (what: string) => () => Promise.reject(new Error(`${what} is not built yet`));
const offline = new Proxy({}, { get: () => notYet("this service binding") });

/** A service through its binding, limited to the methods this service calls (CLIENT_METHODS). */
const bound = <K extends "delivery" | "auth" | "vendors" | "users" | "catalogue">(
  methods: object,
  binding: unknown,
  names: (typeof CLIENT_METHODS)[K],
) =>
  createRpcClient(methods as never, binding as RpcStub, {
    caller: "order-booking-service",
    methods: names,
  }) as unknown as Clients[K];

/** delivery, auth-security, vendor, user and catalogue services through their service bindings. */
export const boundClients = (
  env: Env,
): Pick<Clients, "delivery" | "auth" | "vendors" | "users" | "catalogue"> => ({
  delivery: bound<"delivery">(deliveryServiceMethods, env.DELIVERY, CLIENT_METHODS.delivery),
  auth: bound<"auth">(authSecurityMethods, env.AUTH, CLIENT_METHODS.auth),
  vendors: bound<"vendors">(vendorServiceMethods, env.VENDORS, CLIENT_METHODS.vendors),
  users: bound<"users">(userServiceMethods, env.USERS, CLIENT_METHODS.users),
  catalogue: bound<"catalogue">(catalogueQuotesMethods, env.CATALOGUE, CLIENT_METHODS.catalogue),
});

const handlersCache = new WeakMap<object, Handlers>();

function handlersFor(env: Env): Handlers {
  const cached = handlersCache.get(env);
  if (cached !== undefined) return cached;
  const config = loadEnv(
    Config,
    env,
    createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }),
  );
  const clients = {
    wallet: offline,
    ...boundClients(env),
  } as unknown as Clients;
  const deps: Deps = {
    store: postgresStore(hyperdriveConnect(env.HYPERDRIVE)),
    now: () => Date.now(),
    logger: (correlationId) =>
      createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL }),
    clients,
    vault: noVault,
    settings: defaultSettings,
    // D-138 item 1: the unconfirmed published rates, staging and local only; production refuses.
    taxRates:
      config.TAX_RATES_UNCONFIRMED === undefined
        ? noTaxRates
        : unconfirmedTaxRates(config.TAX_RATES_UNCONFIRMED),
    pickupAttemptKey: config.PICKUP_ATTEMPT_KEY,
    storeContact: pickupStoreContact(clients.vendors),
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
  createBookingDraft(i: unknown, m: unknown) {
    return h(this.env)["createBookingDraft"]?.(i, m);
  }
  updateDraft(i: unknown, m: unknown) {
    return h(this.env)["updateDraft"]?.(i, m);
  }
  /** Only a summary the agent's code marked shown in the last 30 minutes (D-131 item 2). */
  requestConfirmation(i: unknown, m: unknown) {
    return handlersFor(this.env).requestConfirmationMarked(i, m);
  }
  /** The agent's code, after it sent the summary; never a model tool (D-128 item 2). */
  markSummaryShown(i: unknown, m: unknown) {
    return h(this.env)["markSummaryShown"]?.(i, m);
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
  createBookingDraft(i: unknown, m: unknown) {
    return h(this.env)["createBookingDraft"]?.(i, m);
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
    const correlationId = uuidv7();
    try {
      await handlersFor(env).runDue(correlationId);
    } catch (error) {
      // The database unreachable (one order's failure is caught inside): ops see it, next minute retries.
      createLogger({ service: serviceNameOf(env), correlationId }).error("sweep failed", {
        errorType: (error as Error).name,
      });
    }
  },
} satisfies ExportedHandler<Env>;
