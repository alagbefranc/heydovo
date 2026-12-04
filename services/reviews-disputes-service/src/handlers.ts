import { RpcMeta, reviewsDisputesMethods } from "@heydovo/contracts";
import type { KnownErrorCode } from "@heydovo/contracts";

import type { Deps } from "./deps";
import { addDisputeMessage, openDispute, resolveDispute } from "./disputes";
import { handleEvent } from "./events";
import { eraseUser, runDaily, runTimers } from "./jobs";
import { AppError } from "./lib/errors";
import { refuse } from "./refuse";
import { createReview, hideReview, listVendorReviews, replyToReview } from "./reviews";

/**
 * Every method of the contract, independent of how it is reached (src/index.ts puts each on its
 * caller's entrypoint). Every call:
 * - takes `(input, meta)` as packages/sdk sends it, and validates both and its output against
 *   packages/contracts (an output that breaks it is a bug: logged at error, INTERNAL_ERROR);
 * - refuses only with the method's own codes, or those any service may answer, with one generic
 *   message; anything unexpected (a database or R2 failure, a bug) is UNAVAILABLE;
 * - logs only the method, the code and an error's type and SQLSTATE: never the input (review
 *   text, a dispute's words, evidence keys, approval ids) or an error's message.
 */

type Method = keyof typeof reviewsDisputesMethods;
type Work = (deps: Deps, input: never, correlationId: string) => Promise<unknown>;

const METHODS: Record<Method, Work> = {
  createReview,
  replyToReview,
  listVendorReviews,
  hideReview,
  openDispute,
  addDisputeMessage,
  resolveDispute,
};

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

const errorType = (error: unknown): string => (error instanceof Error ? error.name : typeof error);

export function createHandlers(deps: Deps) {
  async function call(method: Method, input: unknown, meta: unknown): Promise<unknown> {
    const parsedMeta = RpcMeta.safeParse(meta);
    if (!parsedMeta.success) throw refuse("VALIDATION_FAILED");
    const { correlationId } = parsedMeta.data;
    const log = deps.logger(correlationId);
    const def = reviewsDisputesMethods[method];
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
      log.error("failed", { method, errorType: errorType(error), sqlState: sqlState(error) });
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
    /**
     * A queue message: VALIDATION_FAILED for one that breaks its contract (dead-letter it). A
     * `user.closed` is erased right after it is recorded; if that fails, the daily job retries.
     */
    handleEvent: async (body: unknown): Promise<"processed" | "duplicate"> => {
      const result = await handleEvent(deps, body);
      if (result.erase !== undefined) {
        const correlationId = (body as { correlationId: string }).correlationId;
        try {
          await eraseUser(deps, result.erase, correlationId);
        } catch (error) {
          deps.logger(correlationId).error("erasure_failed", { errorType: errorType(error) });
        }
      }
      return result.outcome;
    },
    runTimers: (correlationId: string) =>
      runTimers(deps, deps.logger(correlationId), correlationId),
    runDaily: (correlationId: string) => runDaily(deps, deps.logger(correlationId), correlationId),
  };
}

export type Handlers = ReturnType<typeof createHandlers>;
