import { orderBookingMethods, RpcMeta } from "@heydovo/contracts";
import type { KnownErrorCode } from "@heydovo/contracts";

import { chooseOverCapOption, requestExtraConfirmation } from "./courier";
import type { Deps } from "./deps";
import { handleEvent } from "./events";
import { runDue } from "./jobs";
import { createBookingDraft, requestBookingConfirmation } from "./bookings";
import { AppError } from "./lib/errors";
import {
  cancel,
  createDraft,
  getStatus,
  getTrackLink,
  markSummaryShown,
  requestConfirmation,
  switchFulfilment,
  updateDraft,
} from "./orders";
import { answerFinalQuote, getFinalQuote, getFinalQuoteLink, submitFinalQuote } from "./final";
import { updateBookingStatus } from "./pro";
import { refuse } from "./refuse";
import {
  accept,
  decline,
  listVendorOrders,
  markReady,
  proposeSubstitution,
  verifyPickupCode,
} from "./vendor";

/**
 * Every method of the contract that is built, independent of how it is reached (src/index.ts puts
 * each on its caller's entrypoint). Every call validates its input and meta and its output against
 * packages/contracts, refuses only with the method's own codes (or those any service may answer;
 * anything unexpected is UNAVAILABLE), and logs only the method, the code and an error's type:
 * never the input (a pickup code, an address, a link).
 */

type Method = keyof typeof orderBookingMethods;
type Work = (
  deps: Deps,
  input: never,
  correlationId: string,
  door?: { markedOnly?: boolean; linkOwner?: boolean },
) => Promise<unknown>;

/** shortcut: the vendor portal's bookings list is not built yet (CLAUDE.md, open items). */
type Built = Exclude<Method, "listVendorBookings">;

export const METHODS: Record<Built, Work> = {
  createDraft,
  createBookingDraft,
  requestBookingConfirmation,
  updateDraft,
  requestConfirmation,
  markSummaryShown,
  getStatus,
  getTrackLink,
  cancel,
  switchFulfilment,
  accept,
  decline,
  proposeSubstitution,
  markReady,
  verifyPickupCode,
  updateBookingStatus,
  submitFinalQuote,
  getFinalQuote,
  getFinalQuoteLink,
  answerFinalQuote,
  chooseOverCapOption,
  requestExtraConfirmation,
  listVendorOrders,
};

const ANY_METHOD: readonly string[] = [
  "VALIDATION_FAILED",
  "IDEMPOTENCY_KEY_REUSED",
  "UNAVAILABLE",
];

export function createHandlers(deps: Deps) {
  async function call(
    method: Built,
    input: unknown,
    meta: unknown,
    door: { markedOnly?: boolean; linkOwner?: boolean } = {},
  ): Promise<unknown> {
    const parsedMeta = RpcMeta.safeParse(meta);
    if (!parsedMeta.success) throw refuse("VALIDATION_FAILED");
    const { correlationId } = parsedMeta.data;
    const log = deps.logger(correlationId);
    const def = orderBookingMethods[method];
    try {
      const parsed = def.input.safeParse(input);
      if (!parsed.success) throw refuse("VALIDATION_FAILED");
      const output = await METHODS[method](deps, parsed.data as never, correlationId, door);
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
        throw refuse(
          error.code as KnownErrorCode,
          error.code === "INVALID_TRANSITION" ? error.details : undefined,
        );
      }
      log.error("failed", {
        method,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      throw refuse("UNAVAILABLE");
    }
  }

  const methods = Object.fromEntries(
    (Object.keys(METHODS) as Built[]).map((m) => [
      m,
      (input: unknown, meta: unknown) => call(m, input, meta),
    ]),
  ) as Record<Built, (input: unknown, meta: unknown) => Promise<unknown>>;

  /**
   * `cancel` with `by` pinned to the door (review finding 6): a customer's door (the agent, Meta
   * Muse) cancels only as the customer, the admin door only as staff, so no caller can name itself
   * staff and skip the paid-cancellation guard. Anything else is VALIDATION_FAILED.
   */
  const cancelAs =
    (allowed: readonly string[]) =>
    (input: unknown, meta: unknown): Promise<unknown> => {
      const by = (input as { by?: unknown } | null)?.by;
      if (typeof by !== "string" || !allowed.includes(by)) {
        return Promise.reject(refuse("VALIDATION_FAILED"));
      }
      return call("cancel", input, meta);
    };

  return {
    ...methods,
    cancelAs,
    /**
     * `requestConfirmation` on the agent's door (D-131 item 2): only a summary the agent's code
     * marked shown (`markSummaryShown`) within its 30 minutes; otherwise SUMMARY_CHANGED, and the
     * agent sends the summary again. Meta Muse's door keeps the plain method.
     */
    requestConfirmationMarked: (input: unknown, meta: unknown) =>
      call("requestConfirmation", input, meta, { markedOnly: true }),
    /** The secure pages' status (D-142 item 1): only with the link's refId and userId. */
    getStatusForLink: (input: unknown, meta: unknown) =>
      call("getStatus", input, meta, { linkOwner: true }),
    /** The same on the agent's door for a booking's summary (D-131 item 2). */
    requestBookingConfirmationMarked: (input: unknown, meta: unknown) =>
      call("requestBookingConfirmation", input, meta, { markedOnly: true }),
    /**
     * shortcut: the vendor portal's bookings list is not built (CLAUDE.md, open items). Its input
     * is still checked against the contract (VALIDATION_FAILED), then UNAVAILABLE, so the route the
     * gateway holds answers a declared code and never a row.
     */
    listVendorBookings: (input: unknown, meta: unknown): Promise<never> => {
      const def = orderBookingMethods.listVendorBookings;
      const valid = RpcMeta.safeParse(meta).success && def.input.safeParse(input).success;
      return Promise.reject(refuse(valid ? "UNAVAILABLE" : "VALIDATION_FAILED"));
    },
    handleEvent: (body: unknown) => handleEvent(deps, body),
    runDue: (correlationId: string) => runDue(deps, correlationId),
  };
}

export type Handlers = ReturnType<typeof createHandlers>;
