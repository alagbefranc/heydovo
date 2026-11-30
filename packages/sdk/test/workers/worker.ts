import { WorkerEntrypoint } from "cloudflare:workers";

/**
 * A stand-in for the wallet's entrypoint, reached through a real RPC stub (`exports.WalletProbe`),
 * so the sdk client is tested against what a service binding really is, not a plain object.
 */
export class WalletProbe extends WorkerEntrypoint {
  getBalance(input: unknown, meta: unknown): unknown {
    const correlationId = (meta as { correlationId?: unknown } | undefined)?.correlationId;
    if (typeof correlationId !== "string" || (input as { correlationId?: unknown }).correlationId) {
      throw Object.assign(new Error("Invalid input"), { code: "VALIDATION_FAILED", status: 400 });
    }
    return { balanceCents: 4_250, availableCents: 4_250 };
  }

  hold(): never {
    // What a service throws: an AppError-like error with its code and status as own properties.
    throw Object.assign(new Error("Insufficient funds"), {
      code: "INSUFFICIENT_FUNDS",
      status: 402,
    });
  }
}

export default {
  fetch(): Response {
    return new Response("sdk probe");
  },
} satisfies ExportedHandler;
