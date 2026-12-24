import { vendorServiceMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";

import type { Deps } from "./deps";
import { refuse } from "./refuse";

/**
 * One small read, asked once: api-gateway gives the wallet's whole answer 3 seconds and asks a read
 * that failed twice more itself, so waiting longer here or asking again would only add to that.
 */
const TIMEOUT_MS = 1_500;

/** Why there is no timezone, in a fixed word for the log: never the error's own text. */
function reasonOf(error: unknown, waitedMs: number): string {
  if ((error as { code?: unknown }).code === "NOT_FOUND") return "not_found";
  // The sdk names the fields of an answer that breaks the contract; a remote error has none.
  if ("fields" in (error as object)) return "bad_answer";
  return waitedMs >= TIMEOUT_MS ? "timeout" : "no_answer";
}

/**
 * vendor-service's WalletApi over the VENDOR_SERVICE binding (infra/bindings/allow-list.json),
 * through the packages/sdk client: the timezone a store's days are cut in. Any failure (no such
 * store, no location, a timeout, a broken answer) is UNAVAILABLE: never another timezone.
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
    const unavailable = (reason: string) => {
      logger(correlationId).warn("vendor_timezone_unavailable", { reason });
      return refuse("UNAVAILABLE");
    };
    if (client === undefined) throw unavailable("no_binding");
    const started = Date.now();
    const out = await client
      .getVendorTimezone({ vendorId }, { correlationId, retry: "never", timeoutMs: TIMEOUT_MS })
      .catch((error: unknown) => {
        throw unavailable(reasonOf(error, Date.now() - started));
      });
    return out.timezone;
  };
}
