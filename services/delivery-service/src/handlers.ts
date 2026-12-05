import { deliveryServiceMethods, RpcMeta } from "@heydovo/contracts";
import type { KnownErrorCode } from "@heydovo/contracts";

import { book, cancel, get, quote } from "./deliveries";
import type { Deps } from "./deps";
import { AppError } from "./lib/errors";
import { pollDeliveries } from "./poll";
import { handleEvent, runMinutely } from "./privacy";
import { refuse } from "./refuse";
import { handleWebhook } from "./webhook";

/**
 * Every method of the contract, independent of how it is reached (src/index.ts). Every call
 * validates `(input, RpcMeta)` and its output against packages/contracts, refuses only with the
 * method's own codes or those any method may answer, with one generic message, turns anything
 * unexpected (a database or provider failure, a bug) into UNAVAILABLE, and logs the method, the
 * code and an error's name and SQLSTATE only: never an address, a name or a phone number.
 */

type Method = keyof typeof deliveryServiceMethods;
type Work = (deps: Deps, input: never, correlationId: string) => Promise<unknown>;

const METHODS: Record<Method, Work> = { quote, book, cancel, get };

const ANY_METHOD: readonly string[] = [
  "VALIDATION_FAILED",
  "IDEMPOTENCY_KEY_REUSED",
  "UNAVAILABLE",
];

const sqlState = (error: unknown): string | undefined => {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as Record<string, unknown>)["code"];
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
};

export function createHandlers(deps: Deps) {
  async function call(method: Method, input: unknown, meta: unknown): Promise<unknown> {
    const parsedMeta = RpcMeta.safeParse(meta);
    if (!parsedMeta.success) throw refuse("VALIDATION_FAILED");
    const { correlationId } = parsedMeta.data;
    const log = deps.logger(correlationId);
    const def = deliveryServiceMethods[method];
    try {
      const parsed = def.input.safeParse(input);
      if (!parsed.success) throw refuse("VALIDATION_FAILED");
      const output = await METHODS[method](deps, parsed.data as never, correlationId);
      const checked = def.output.safeParse(output);
      if (!checked.success) {
        log.error("output breaks its contract", { method });
        throw refuse("INTERNAL_ERROR");
      }
      return checked.data;
    } catch (error) {
      if (error instanceof AppError) {
        const allowed =
          error.code === "INTERNAL_ERROR" ||
          ANY_METHOD.includes(error.code) ||
          (def.errors as readonly string[]).includes(error.code);
        if (!allowed) {
          log.error("undeclared refusal", { method, code: error.code });
          throw refuse("UNAVAILABLE");
        }
        log.info("refused", { method, code: error.code });
        throw refuse(error.code as KnownErrorCode);
      }
      log.error("failed", {
        method,
        errorType: error instanceof Error ? error.name : typeof error,
        sqlState: sqlState(error),
      });
      throw refuse("UNAVAILABLE");
    }
  }

  const methods = Object.fromEntries(
    (Object.keys(METHODS) as Method[]).map((m) => [
      m,
      (input: unknown, meta: unknown) => call(m, input, meta),
    ]),
  ) as Record<Method, (input: unknown, meta: unknown) => Promise<unknown>>;

  return {
    ...methods,
    /** A queue message: VALIDATION_FAILED for one that breaks its contract (dead-letter it). */
    handleEvent: (body: unknown) => handleEvent(deps, body),
    /** The provider's webhook: the HTTP status to answer. */
    webhook: async (request: Request, correlationId = crypto.randomUUID()) =>
      new Response(null, { status: await handleWebhook(deps, request, correlationId) }),
    /** Retention every minute; on staging also the poll (D-151), even when retention fails. */
    runMinutely: async (correlationId: string) => {
      const log = deps.logger(correlationId);
      try {
        await runMinutely(deps, log, correlationId);
      } finally {
        if (deps.pollDeliveries === true) await pollDeliveries(deps, log, correlationId);
      }
    },
  };
}

export type Handlers = ReturnType<typeof createHandlers>;
