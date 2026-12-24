import { vendorServiceMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { CallOptions, RpcStub } from "@heydovo/sdk";

import type { Deps } from "./deps";
import type { AppError } from "./lib/errors";
import { refuse } from "./refuse";

/**
 * vendor-service's WalletApi over the VENDOR_SERVICE binding (infra/bindings/allow-list.json),
 * through the packages/sdk client: the timezone a store's days are cut in, and the owner's email for
 * a new payout account.
 *
 * Each is one small read, asked once: api-gateway gives the wallet's whole answer 3 seconds for a
 * read (and asks one that failed twice more itself) and 10 for the onboarding link, so waiting
 * longer here or asking again would only add to that.
 */
const TIMEOUT_MS = 1_500;

/** Why there is no answer, in a fixed word for the log: never the error's own text. */
function reasonOf(error: unknown, waitedMs: number): string {
  const { code } = error as { code?: unknown };
  if (code === "NOT_FOUND") return "not_found";
  if (code === "FORBIDDEN") return "forbidden";
  // The sdk names the fields of an answer that breaks the contract; a remote error has none.
  if ("fields" in (error as object)) return "bad_answer";
  return waitedMs >= TIMEOUT_MS ? "timeout" : "no_answer";
}

/** Asks once; without the binding, or on any failure, throws what `refusal` makes of the reason. */
async function askOnce<T>(
  ask: ((options: CallOptions) => Promise<T>) | undefined,
  correlationId: string,
  refusal: (reason: string) => AppError,
): Promise<T> {
  if (ask === undefined) throw refusal("no_binding");
  const started = Date.now();
  return ask({ correlationId, retry: "never", timeoutMs: TIMEOUT_MS }).catch((error: unknown) => {
    throw refusal(reasonOf(error, Date.now() - started));
  });
}

/**
 * The timezone a store's days are cut in. Any failure (no such store, no location, a timeout, a
 * broken answer) is UNAVAILABLE: never another timezone.
 */
export function vendorTimezoneFrom(
  stub: RpcStub | undefined,
  logger: Deps["logger"],
): Deps["vendorTimezone"] {
  const client =
    stub &&
    createRpcClient(vendorServiceMethods, stub, {
      caller: "wallet-payments-service",
      methods: ["getVendorTimezone"],
    });
  return async (vendorId, correlationId) => {
    const out = await askOnce(
      client && ((options) => client.getVendorTimezone({ vendorId }, options)),
      correlationId,
      (reason) => {
        logger(correlationId).warn("vendor_timezone_unavailable", { reason });
        return refuse("UNAVAILABLE");
      },
    );
    return out.timezone;
  };
}

/**
 * The store owner's confirmed sign-in email (D-248), which Stripe needs for a new payout account;
 * passed on to Stripe only, never logged or stored here. FORBIDDEN: vendor-service says the store is
 * rejected or closed. Any other failure (no confirmed email, no answer) is UNAVAILABLE; the log's
 * word tells them apart.
 */
export function payoutEmailFrom(
  stub: RpcStub | undefined,
  logger: Deps["logger"],
): Deps["payoutEmail"] {
  const client =
    stub &&
    createRpcClient(vendorServiceMethods, stub, {
      caller: "wallet-payments-service",
      methods: ["getPayoutContact"],
    });
  return async (vendorId, correlationId) => {
    const out = await askOnce(
      client && ((options) => client.getPayoutContact({ vendorId }, options)),
      correlationId,
      (reason) => {
        logger(correlationId).warn("payout_contact_unavailable", { reason });
        return refuse(reason === "forbidden" ? "FORBIDDEN" : "UNAVAILABLE");
      },
    );
    return out.email;
  };
}
