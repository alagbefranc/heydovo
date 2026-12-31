import {
  authSecurityMethods,
  catalogueQuotesMethods,
  deliveryServiceMethods,
  orderBookingMcpMethods,
  RpcMeta,
  userServiceMethods,
  vendorServiceMethods,
  walletPaymentsMethods,
} from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import { WorkerEntrypoint } from "cloudflare:workers";

import { kvAlerter } from "./alerts";
import { Config } from "./config";
import { hyperdriveConnect, postgresDb, postgresStore } from "./db";
import { CLIENT_METHODS, defaultSettings, noTaxRates, pickupStoreContact, vaultFrom } from "./deps";
import type { Clients, Deps } from "./deps";
import { notActedOn, onItsQueue } from "./events";
import { autoAcceptVendors } from "./auto";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import type { Logger } from "./lib/logger";
import { publish } from "./publisher";
import { refuse } from "./refuse";
import { unconfirmedTaxRates } from "./tax";

/**
 * order-booking-service, step 13: product orders from draft to completion, vendor actions, the
 * courier and over-cap rules, cancellations and refunds (CLAUDE.md, "Built (step 13)").
 *
 * One named entrypoint per caller, each exposing only that caller's methods (packages/contracts
 * `callers`, and `web` for api-gateway), built by composition. api-gateway binds `SecurePagesApi`
 * and `VendorPortalApi` (D-199); `WebApi` is bound by nobody, nor is `McpApi`, which is closed until
 * Meta Muse's methods are built.
 * The Worker runs on the Postgres store (src/db.ts, through Hyperdrive as svc_orders_app) and calls
 * delivery-service, auth-security-service, vendor-service and user-service (each one's
 * OrderBookingApi but delivery's), catalogue-quotes-service's and wallet-payments-service's
 * OrderBookingApi through their service bindings (wrangler.jsonc). Pricing in production fails
 * closed until the accountant confirms the tax rates (`noTaxRates`; staging and local use
 * TAX_RATES_UNCONFIRMED, D-138). Events: the outbox is published after every write and every
 * minute (src/publisher.ts); the queue consumer takes our inbox and the two private lanes (D-058).
 */

/** A service through its binding, limited to the methods this service calls (CLIENT_METHODS). */
const bound = <K extends keyof Clients>(
  methods: object,
  binding: unknown,
  names: (typeof CLIENT_METHODS)[K],
) =>
  createRpcClient(methods as never, binding as RpcStub, {
    caller: "order-booking-service",
    methods: names,
  }) as unknown as Clients[K];

/** Every service this one calls, through its service binding. */
export const boundClients = (env: Env): Clients => ({
  delivery: bound<"delivery">(deliveryServiceMethods, env.DELIVERY, CLIENT_METHODS.delivery),
  auth: bound<"auth">(authSecurityMethods, env.AUTH, CLIENT_METHODS.auth),
  vendors: bound<"vendors">(vendorServiceMethods, env.VENDORS, CLIENT_METHODS.vendors),
  users: bound<"users">(userServiceMethods, env.USERS, CLIENT_METHODS.users),
  catalogue: bound<"catalogue">(catalogueQuotesMethods, env.CATALOGUE, CLIENT_METHODS.catalogue),
  wallet: bound<"wallet">(walletPaymentsMethods, env.WALLET, CLIENT_METHODS.wallet),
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
  const clients = boundClients(env);
  const now = () => Date.now();
  const logger: Deps["logger"] = (correlationId) =>
    createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
  const deps: Deps = {
    store: postgresStore(hyperdriveConnect(env.HYPERDRIVE)),
    now,
    logger,
    alert: kvAlerter(env.OPS_KV, now, logger),
    clients,
    vault: vaultFrom(config.VAULT_ENABLED, clients.wallet),
    pointsEnabled: config.POINTS_ENABLED === "true",
    bookingsLifecycle: config.BOOKINGS_LIFECYCLE_ENABLED === "true",
    noCourierOffer: config.NO_COURIER_OFFER_ENABLED === "true",
    settings: defaultSettings,
    // D-138 item 1: the unconfirmed published rates, staging and local only; production refuses.
    taxRates:
      config.TAX_RATES_UNCONFIRMED === undefined
        ? noTaxRates
        : unconfirmedTaxRates(config.TAX_RATES_UNCONFIRMED),
    pickupAttemptKey: config.PICKUP_ATTEMPT_KEY,
    storeContact: pickupStoreContact(clients.vendors),
    autoAcceptVendorIds: autoAcceptVendors(config),
  };
  const handlers = createHandlers(deps);
  handlersCache.set(env, handlers);
  return handlers;
}

type Call = (input: unknown, meta: unknown) => Promise<unknown>;
const h = (env: Env) => handlersFor(env) as unknown as Record<string, Call>;

const publishNow = (env: Env, log: Logger) =>
  publish(
    postgresDb(hyperdriveConnect(env.HYPERDRIVE)),
    env as unknown as Record<string, unknown>,
    log,
  );

/** The publisher after a write: never fails the call; the minute's cron retries. */
function publishLater(env: Env, ctx: ExecutionContext): void {
  const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
  ctx.waitUntil(
    publishNow(env, log).catch((error: unknown) => {
      log.warn("outbox_publish_failed", { errorType: (error as Error).name });
    }),
  );
}

/** A write: its events leave at once (the customer's status texts), not at the next minute. */
async function write(
  env: Env,
  ctx: ExecutionContext,
  work: Call | undefined,
  i: unknown,
  m: unknown,
): Promise<unknown> {
  try {
    return await work?.(i, m);
  } finally {
    publishLater(env, ctx);
  }
}

/** agent-orchestrator: the customer's order tools and the vendor tools (text doors). */
export class AgentApi extends WorkerEntrypoint<Env> {
  createDraft(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["createDraft"], i, m);
  }
  createBookingDraft(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["createBookingDraft"], i, m);
  }
  updateDraft(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["updateDraft"], i, m);
  }
  /** Only a summary the agent's code marked shown in the last 30 minutes (D-131 item 2). */
  requestConfirmation(i: unknown, m: unknown) {
    return write(this.env, this.ctx, handlersFor(this.env).requestConfirmationMarked, i, m);
  }
  /** Only a booking summary the agent's code marked shown in the last 30 minutes (D-131 item 2). */
  requestBookingConfirmation(i: unknown, m: unknown) {
    return write(this.env, this.ctx, handlersFor(this.env).requestBookingConfirmationMarked, i, m);
  }
  /** The agent's code, after it sent the summary; never a model tool (D-128 item 2). */
  markSummaryShown(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["markSummaryShown"], i, m);
  }
  getStatus(i: unknown, m: unknown) {
    return h(this.env)["getStatus"]?.(i, m);
  }
  /** The short `track` link texted at pick-up (D-153); it writes nothing here, so no publish. */
  getTrackLink(i: unknown, m: unknown) {
    return h(this.env)["getTrackLink"]?.(i, m);
  }
  cancel(i: unknown, m: unknown) {
    return write(this.env, this.ctx, handlersFor(this.env).cancelAs(["user"]), i, m);
  }
  switchFulfilment(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["switchFulfilment"], i, m);
  }
  chooseOverCapOption(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["chooseOverCapOption"], i, m);
  }
  requestExtraConfirmation(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["requestExtraConfirmation"], i, m);
  }
  accept(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["accept"], i, m);
  }
  decline(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["decline"], i, m);
  }
  proposeSubstitution(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["proposeSubstitution"], i, m);
  }
  markReady(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["markReady"], i, m);
  }
  verifyPickupCode(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["verifyPickupCode"], i, m);
  }
  /** A pro's steps on a booking (order-booking B, D-179): on the way, started, no-show, cancel. */
  updateBookingStatus(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["updateBookingStatus"], i, m);
  }
  /** The pro's final price by text (order-booking C, D-166 item 3). */
  submitFinalQuote(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["submitFinalQuote"], i, m);
  }
  /** The final price's page link or the difference's pay link, to text (D-184); writes nothing here. */
  getFinalQuoteLink(i: unknown, m: unknown) {
    return h(this.env)["getFinalQuoteLink"]?.(i, m);
  }
}

/**
 * Meta Muse's door, not built yet (docs/ALGORITHMS.md §24): the call is checked against the
 * connector's own shape (VALIDATION_FAILED), then UNAVAILABLE. No handler, store or binding is
 * reached: the code behind the plain methods does not check whose order a call names.
 */
function closedToMuse(
  method: keyof typeof orderBookingMcpMethods,
  input: unknown,
  meta: unknown,
): Promise<never> {
  const valid =
    RpcMeta.safeParse(meta).success &&
    orderBookingMcpMethods[method].input.safeParse(input).success;
  return Promise.reject(refuse(valid ? "UNAVAILABLE" : "VALIDATION_FAILED"));
}

/**
 * mcp-connector-service (Meta Muse): exactly the methods of ORDER_BOOKING_MCP_ENTRYPOINT, closed
 * until each one checks the customer's id. Nothing binds it.
 */
export class McpApi extends WorkerEntrypoint<Env> {
  createDraft(i: unknown, m: unknown) {
    return closedToMuse("createDraft", i, m);
  }
  updateDraft(i: unknown, m: unknown) {
    return closedToMuse("updateDraft", i, m);
  }
  switchFulfilment(i: unknown, m: unknown) {
    return closedToMuse("switchFulfilment", i, m);
  }
  requestConfirmation(i: unknown, m: unknown) {
    return closedToMuse("requestConfirmation", i, m);
  }
  createBookingDraft(i: unknown, m: unknown) {
    return closedToMuse("createBookingDraft", i, m);
  }
  requestBookingConfirmation(i: unknown, m: unknown) {
    return closedToMuse("requestBookingConfirmation", i, m);
  }
  getStatus(i: unknown, m: unknown) {
    return closedToMuse("getStatus", i, m);
  }
  cancel(i: unknown, m: unknown) {
    return closedToMuse("cancel", i, m);
  }
}

/** admin-service: read an order and cancel it. */
export class AdminApi extends WorkerEntrypoint<Env> {
  getStatus(i: unknown, m: unknown) {
    return h(this.env)["getStatus"]?.(i, m);
  }
  cancel(i: unknown, m: unknown) {
    return write(this.env, this.ctx, handlersFor(this.env).cancelAs(["staff"]), i, m);
  }
}

/** api-gateway: the vendor portal's actions and list, and the tracking page's status. */
export class WebApi extends WorkerEntrypoint<Env> {
  getStatus(i: unknown, m: unknown) {
    return h(this.env)["getStatus"]?.(i, m);
  }
  accept(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["accept"], i, m);
  }
  decline(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["decline"], i, m);
  }
  proposeSubstitution(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["proposeSubstitution"], i, m);
  }
  markReady(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["markReady"], i, m);
  }
  verifyPickupCode(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["verifyPickupCode"], i, m);
  }
  updateBookingStatus(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["updateBookingStatus"], i, m);
  }
  submitFinalQuote(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["submitFinalQuote"], i, m);
  }
  listVendorOrders(i: unknown, m: unknown) {
    return h(this.env)["listVendorOrders"]?.(i, m);
  }
}

/**
 * Only a vendor through the portal (D-199), as api-gateway builds the actor from a vendor session:
 * any other actor (a customer, the agent, staff, a vendor by text) is sent on without it, so the
 * contract refuses it (VALIDATION_FAILED) before anything is read.
 */
function portalVendor(input: unknown): unknown {
  const actor = (input as { actor?: { kind?: unknown; via?: unknown } } | null)?.actor;
  return actor?.kind === "vendor" && actor.via === "portal" ? input : {};
}

/**
 * api-gateway for the vendor portal (D-028, D-199): exactly the methods packages/contracts routes to
 * `VendorPortalApi`, each with the vendor actor only.
 */
export class VendorPortalApi extends WorkerEntrypoint<Env> {
  accept(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["accept"], portalVendor(i), m);
  }
  decline(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["decline"], portalVendor(i), m);
  }
  proposeSubstitution(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["proposeSubstitution"], portalVendor(i), m);
  }
  markReady(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["markReady"], portalVendor(i), m);
  }
  verifyPickupCode(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["verifyPickupCode"], portalVendor(i), m);
  }
  updateBookingStatus(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["updateBookingStatus"], portalVendor(i), m);
  }
  submitFinalQuote(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["submitFinalQuote"], portalVendor(i), m);
  }
  listVendorOrders(i: unknown, m: unknown) {
    return handlersFor(this.env).listVendorOrders(portalVendor(i), m);
  }
  /** shortcut: not built yet (CLAUDE.md, open items): UNAVAILABLE, never another vendor's rows. */
  listVendorBookings(i: unknown, m: unknown) {
    return handlersFor(this.env).listVendorBookings(portalVendor(i), m);
  }
}

/**
 * api-gateway for the secure pages (approve, pay, track; D-142 item 1): `getStatus` of the link's
 * own order or booking, the gateway supplying its refId and userId from the verified link; never
 * the pickup code (the contract's output).
 */
export class SecurePagesApi extends WorkerEntrypoint<Env> {
  getStatus(i: unknown, m: unknown) {
    return handlersFor(this.env).getStatusForLink(i, m);
  }
  /** The final-price page's read and answer (D-166 item 18), the link's booking and user. */
  getFinalQuote(i: unknown, m: unknown) {
    return h(this.env)["getFinalQuote"]?.(i, m);
  }
  answerFinalQuote(i: unknown, m: unknown) {
    return write(this.env, this.ctx, h(this.env)["answerFinalQuote"], i, m);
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

  /**
   * Our inbox and the two private lanes (D-058): an event only auth-security or the wallet
   * publishes is taken only from its sender's lane, and a lane carries nothing else; anything
   * refused, malformed or failing is retried, then dead-lettered (wrangler.jsonc).
   */
  async queue(batch, env, ctx): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    for (const message of batch.messages) {
      try {
        const ignored = notActedOn(message.body);
        if (ignored !== undefined) {
          log.info("event_not_acted_on", { type: ignored });
          message.ack();
          continue;
        }
        if (!onItsQueue(batch.queue, message.body)) {
          log.error("event_on_wrong_queue", { queue: batch.queue });
          throw new Error("event on the wrong queue");
        }
        await handlersFor(env).handleEvent(message.body);
        message.ack();
      } catch (error) {
        log.warn("event_retried", {
          errorType: error instanceof Error ? error.name : typeof error,
          attempts: message.attempts,
        });
        message.retry({ delaySeconds: 30 });
      }
    }
    publishLater(env, ctx);
  },

  /** The minute's sweep: timeouts, pending courier bookings and wallet steps (src/jobs.ts); then the outbox. */
  async scheduled(_controller, env): Promise<void> {
    const correlationId = uuidv7();
    const log = createLogger({ service: serviceNameOf(env), correlationId });
    try {
      await handlersFor(env).runDue(correlationId);
    } catch (error) {
      // The database unreachable (one order's failure is caught inside): ops see it, next minute retries.
      log.error("sweep failed", { errorType: (error as Error).name });
    }
    try {
      await publishNow(env, log);
    } catch (error) {
      log.error("outbox_publish_failed", { errorType: (error as Error).name });
    }
  },
} satisfies ExportedHandler<Env>;
