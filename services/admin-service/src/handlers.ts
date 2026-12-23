import { adminServiceMethods, RpcMeta } from "@heydovo/contracts";
import type { KnownErrorCode } from "@heydovo/contracts";

import type { Deps } from "./deps";
import { AppError } from "./lib/errors";
import { lowerIds } from "./lib/ids";
import { errorFields, refuse } from "./refuse";
import { assignReviewItem, listReviewItems, resolveReviewItem } from "./reviews";

/**
 * Every method of the contract, independent of how it is reached (src/index.ts). Every call:
 * - takes `(input, meta)` as packages/sdk sends it, and validates both and its output against
 *   packages/contracts (an output that breaks it is a bug: logged at error, INTERNAL_ERROR);
 * - refuses only with the method's own codes, or those any service may answer, with one generic
 *   message; anything unexpected (a database failure, a bug) is UNAVAILABLE;
 * - logs only the method, the code and an error's type and SQLSTATE: never the input (a
 *   resolution's words, a staff phone) or an error's message.
 */

type Method = keyof typeof adminServiceMethods;
type Work = (deps: Deps, input: never, correlationId: string) => Promise<unknown>;

const METHODS: Record<Method, Work> = { listReviewItems, assignReviewItem, resolveReviewItem };

const ANY_METHOD: readonly string[] = [
  "VALIDATION_FAILED",
  "IDEMPOTENCY_KEY_REUSED",
  "UNAVAILABLE",
];

export async function handle(
  deps: Deps,
  method: Method,
  input: unknown,
  meta: unknown,
): Promise<unknown> {
  const parsedMeta = RpcMeta.safeParse(meta);
  if (!parsedMeta.success) throw refuse("VALIDATION_FAILED");
  const { correlationId } = parsedMeta.data;
  const log = deps.logger(correlationId);
  const def = adminServiceMethods[method];
  try {
    const parsed = def.input.safeParse(input);
    if (!parsed.success) throw refuse("VALIDATION_FAILED");
    const output = await METHODS[method](deps, lowerIds(parsed.data) as never, correlationId);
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
    log.error("failed", { method, ...errorFields(error) });
    throw refuse("UNAVAILABLE");
  }
}
