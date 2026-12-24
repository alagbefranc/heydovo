import { authSecurityEvents, privacyEvents, userServiceEvents } from "@heydovo/contracts";
import type { Envelope, EventDef } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";

import { emit, errorType, sqlState, stableId, SYSTEM } from "./deps";
import { freezeLinks } from "./links";
import type { Deps } from "./deps";
import type { Logger } from "./lib/logger";
import { POINTS_RULES } from "./points";
import { refuse } from "./refuse";
import { StripeError } from "./stripe";
import type { Tx } from "./store";

/**
 * Closing and erasure (docs/ALGORITHMS.md §22; D-089, D-091 items 4 and 5), and the daily points
 * expiry (§6). On `user.closed` the customer's Stripe Customer is deleted (which removes its saved
 * cards at Stripe at once), the Vault's references are erased here, unspent points are cancelled,
 * and `privacy.erasure_completed` answers user-service. The ledger and payment records stay
 * (financial records). shortcut: built, no queue consumer bound yet (as user-service's).
 */

/** The events this service consumes; a freeze closes the customer's pay-page links (D-152). */
export const CONSUMED = {
  "user.closed": userServiceEvents["user.closed"],
  "security.block_set": authSecurityEvents["security.block_set"],
} as const;

async function cancelPoints(
  tx: Tx,
  userId: string,
  now: Date,
  kind: "cancel" | "expire",
  key: string,
) {
  // Every point counts here, arrived or not.
  const balance = await tx.pointsBalance(userId, now);
  const available = balance.available + balance.arriving;
  if (available <= 0) return 0;
  await tx.insertPoints({
    id: await stableId(`points:${key}`),
    userId,
    kind,
    points: -available,
    entryKey: key,
    availableAt: now,
    createdAt: now,
  });
  return available;
}

export async function handleEvent(
  deps: Deps,
  body: unknown,
): Promise<"processed" | "duplicate" | "ignored"> {
  const type =
    body !== null && typeof body === "object"
      ? (body as Record<string, unknown>)["type"]
      : undefined;
  if (typeof type !== "string" || !Object.hasOwn(CONSUMED, type)) throw refuse("VALIDATION_FAILED");
  const parsed = parseEvent(CONSUMED[type as keyof typeof CONSUMED] as EventDef, body);
  if (!parsed.ok) throw refuse("VALIDATION_FAILED");
  const event = parsed.event as Envelope;
  if (event.type === "security.block_set")
    return freezeLinks(deps, {
      id: event.id,
      occurredAt: event.occurredAt,
      data: event.data as { subjectType: string; subjectId: string; kind: string },
    });
  const userId = (event.data as { userId: string }).userId;
  // Stripe first, outside the transaction: a failure leaves the event to be retried.
  const customer = await deps.store.tx(SYSTEM, (tx) => tx.customer(userId));
  if (customer !== undefined) {
    try {
      await deps.stripe.deleteCustomer(customer);
    } catch (error) {
      // Deleted already (a retry after the transaction below failed): nothing left to delete.
      const gone =
        error instanceof StripeError &&
        error.failure === "invalid" &&
        error.stripeCode === "resource_missing";
      if (!gone) throw error;
    }
  }
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      if (!(await tx.recordEvent(event.id))) return "duplicate";
      const now = new Date(deps.now());
      await tx.eraseVault(userId);
      await cancelPoints(tx, userId, now, "cancel", `cancel:${userId}`);
      await emit(tx, deps.now, privacyEvents["privacy.erasure_completed"], {
        data: { userId, service: "wallet-payments-service" },
        correlationId: event.correlationId,
        idempotencyKey: `privacy.erasure_completed:${userId}`,
      });
      return "processed";
    },
    "write",
  );
}

/**
 * The daily job's cron (wrangler.jsonc, 05:17 UTC); every other run only publishes the outbox. Not
 * exported from src/index.ts: a Worker's main module may export only handlers.
 */
export const DAILY_CRON = "17 5 * * *";

/**
 * The daily job: points expire only after 12 months without a completed order (D-089 item 7), each
 * person on their own (D-243): one that fails is logged for ops at error (`points_expiry_failed`,
 * never who) and stays in the list, so the next day takes them again, and the others go on. The run
 * then throws, so Cloudflare shows it failed.
 * shortcut: the 60-day warning text needs a points event in packages/contracts (open).
 */
export async function runDaily(deps: Deps, log: Logger) {
  const now = new Date(deps.now());
  const before = new Date(now);
  before.setUTCMonth(before.getUTCMonth() - POINTS_RULES.inactivityMonths);
  const users = await deps.store.tx(SYSTEM, (tx) => tx.inactiveWithPoints(before, 200));
  let expired = 0;
  let failed = 0;
  for (const userId of users) {
    try {
      expired += await deps.store.tx(
        SYSTEM,
        async (tx) => {
          const p = await tx.progress(userId, true);
          if (p?.lastCompletedAt === undefined || p.lastCompletedAt >= before) return 0;
          return cancelPoints(
            tx,
            userId,
            now,
            "expire",
            `expire:${userId}:${p.lastCompletedAt.toISOString()}`,
          );
        },
        "write",
      );
    } catch (error) {
      failed += 1;
      log.error("points_expiry_failed", {
        errorType: errorType(error),
        sqlState: sqlState(error),
      });
    }
  }
  log.info("daily", { users: users.length, expired });
  if (failed > 0) {
    log.error("daily_job_failed", { step: "points_expiry", failed });
    throw new Error("daily job failed: points_expiry");
  }
  return { users: users.length, expired };
}
