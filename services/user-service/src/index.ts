import { WorkerEntrypoint } from "cloudflare:workers";

import { Config } from "./config";
import { hyperdriveConnect, postgresStore } from "./db";
import { noOpenOrders, noReviewItems, servedAreaFor } from "./deps";
import { consume } from "./events";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import { mapboxGeocoder } from "./mapbox";

/**
 * user-service, step 7: accounts, onboarding, consents, the verified condition, addresses, the
 * security email and privacy (services/user-service/CLAUDE.md, "Built (step 7)").
 *
 * One named entrypoint per caller (infra/bindings/allow-list.json), each exposing only its own
 * methods and built by composition (RPC exposes inherited methods, so none extends another):
 * - AuthSecurityProfileApi (auth-security-service, packages/contracts USER_SECURITY_ENTRYPOINT):
 *   getById, getByPhone, getByBsuid, saveEmailAddress, confirmEmailAddress, removeEmailAddress
 * - MessagingErasureApi (messaging-gateway, USER_MESSAGING_ENTRYPOINT, D-119): getErasureTarget
 * - NotificationEmailApi (notification-service, USER_NOTIFICATION_ENTRYPOINT): getSecurityEmail
 * - SecurePagesApi (api-gateway, WEB_ENTRYPOINT): recordConsent (the setup page), exportData and
 *   closeAccount (the privacy page, confirmed with an OTP)
 * - AgentApi (agent-orchestrator, USER_AGENT_ENTRYPOINT, D-128 item 2): getByPhone, getByBsuid,
 *   createPending, updateProfile, addAddress, listAddresses, setDefaultAddress, getOnboarding,
 *   setOnboardingStep
 * - OrderBookingApi (order-booking-service, USER_ORDER_BOOKING_ENTRYPOINT, D-131 item 1, D-133):
 *   getCourierContact, getDeliveryAddress
 * The other callers (messaging-gateway's lookups, mcp-connector, admin-service, and
 * notification-service's getById) need a guarded entrypoint row each, which the owner approves
 * first: until then their methods are built and on no entrypoint.
 * The default export answers `GET /health` and runs the daily job; the Worker has no route.
 */

const handlersCache = new WeakMap<object, Handlers>();

function handlersFor(env: Env): Handlers {
  const cached = handlersCache.get(env);
  if (cached !== undefined) return cached;
  const config = loadEnv(
    Config,
    env,
    createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }),
  );
  const logger = (correlationId: string) =>
    createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
  const token = config.MAPS_API_KEY;
  const handlers = createHandlers({
    store: postgresStore(hyperdriveConnect(env.HYPERDRIVE, logger(uuidv7()))),
    now: () => Date.now(),
    logger,
    // Without MAPS_API_KEY only addAddress answers UNAVAILABLE (logged at error).
    geocoder:
      token === undefined
        ? undefined
        : mapboxGeocoder({ token, fetch: (input, init) => fetch(input, init) }),
    servedArea: servedAreaFor(config),
    openOrders: noOpenOrders,
    reviewItems: noReviewItems,
  });
  handlersCache.set(env, handlers);
  return handlers;
}

/**
 * agent-orchestrator alone (D-128 item 2; packages/contracts USER_AGENT_ENTRYPOINT): the sender's
 * lookup, a pending user, the profile, addresses and onboarding.
 */
export class AgentApi extends WorkerEntrypoint<Env> {
  async getByPhone(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getByPhone(input, meta);
  }

  async getByBsuid(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getByBsuid(input, meta);
  }

  async createPending(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).createPending(input, meta);
  }

  async updateProfile(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).updateProfile(input, meta);
  }

  async addAddress(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).addAddress(input, meta);
  }

  async listAddresses(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).listAddresses(input, meta);
  }

  async setDefaultAddress(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).setDefaultAddress(input, meta);
  }

  async getOnboarding(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getOnboarding(input, meta);
  }

  async setOnboardingStep(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).setOnboardingStep(input, meta);
  }
}

/**
 * order-booking-service alone (D-131 item 1, D-133): the courier's contact (name and phone only)
 * and the one address chosen for an order.
 */
export class OrderBookingApi extends WorkerEntrypoint<Env> {
  async getCourierContact(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getCourierContact(input, meta);
  }

  async getDeliveryAddress(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getDeliveryAddress(input, meta);
  }
}

/** auth-security-service alone (D-095 item 1, D-096 item 7, D-099, D-100). */
export class AuthSecurityProfileApi extends WorkerEntrypoint<Env> {
  async getById(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getById(input, meta);
  }

  async getByPhone(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getByPhone(input, meta);
  }

  async getByBsuid(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getByBsuid(input, meta);
  }

  async saveEmailAddress(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).saveEmailAddress(input, meta);
  }

  async confirmEmailAddress(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).confirmEmailAddress(input, meta);
  }

  async removeEmailAddress(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).removeEmailAddress(input, meta);
  }
}

/** messaging-gateway alone (D-119 item 2): the number whose messages to erase. */
export class MessagingErasureApi extends WorkerEntrypoint<Env> {
  async getErasureTarget(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getErasureTarget(input, meta);
  }
}

/** notification-service alone (D-096 item 8). */
export class NotificationEmailApi extends WorkerEntrypoint<Env> {
  async getSecurityEmail(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getSecurityEmail(input, meta);
  }
}

/** api-gateway alone, for the secure pages (D-021, D-096 item 9). */
export class SecurePagesApi extends WorkerEntrypoint<Env> {
  async recordConsent(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).recordConsent(input, meta);
  }

  async exportData(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).exportData(input, meta);
  }

  async closeAccount(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).closeAccount(input, meta);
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
   * Our inbox and the two private lanes (D-058, src/events.ts `consume`): an event only
   * auth-security or the wallet publishes is taken only from its sender's lane, and a lane carries
   * nothing else; anything refused, malformed or failing is retried, then dead-lettered.
   */
  async queue(batch, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    await consume(batch.queue, batch.messages, (body) => handlersFor(env).handleEvent(body), log);
  },

  /** The daily erasure job (docs/ALGORITHMS.md §22, D-100 item 3); throws if any part failed. */
  async scheduled(_controller, env): Promise<void> {
    await handlersFor(env).runDaily(uuidv7());
  },
} satisfies ExportedHandler<Env>;
