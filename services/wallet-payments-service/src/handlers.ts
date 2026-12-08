import { RpcMeta, walletPaymentsMethods } from "@heydovo/contracts";
import type { KnownErrorCode } from "@heydovo/contracts";

import { getChargebackCase, submitChargebackEvidence } from "./chargebacks";
import type { Deps } from "./deps";
import { alertLapsingHolds } from "./lapse";
import { AppError } from "./lib/errors";
import { createPaymentLink, getCheckoutUrl, getPaymentSession, sweepLinks } from "./links";
import {
  capture,
  closeWallet,
  compensateVendor,
  createTopUpLink,
  getBalance,
  hold,
  pointsOf,
  release,
} from "./payments";
import { handleEvent, runDaily } from "./privacy";
import { ADMIN_REASONS, ORDER_BOOKING_REASONS, refund } from "./refunds";
import type { RefundInput } from "./refunds";
import { refuse } from "./refuse";
import {
  createVaultLink,
  getDefaultCard,
  getVault,
  listCards,
  removeCard,
  setDefaultCard,
  startCardSetup,
} from "./vault";
import {
  createConnectOnboardingLink,
  getLedger,
  getVendorEarnings,
  getVendorStatement,
  listVendorPayouts,
  runPayouts,
} from "./vendors";

/**
 * Every method of the contract, independent of how it is reached (src/index.ts puts each on its
 * caller's entrypoint). Every call:
 * - takes `(input, meta)` as packages/sdk sends it, and validates both and its output against
 *   packages/contracts (an output that breaks it is a bug: logged at error, INTERNAL_ERROR);
 * - refuses only with the method's own codes, or those any service may answer, with one generic
 *   message; anything unexpected (a database or Stripe failure, a bug) is UNAVAILABLE;
 * - logs only the method, the code and an error's type and SQLSTATE: never the input (an approval
 *   id, an amount with a user, a Stripe id) or an error's message.
 * `refund` has two doors: order-booking's reasons and admin-service's (WALLET_ENTRYPOINTS).
 */

type Method = keyof typeof walletPaymentsMethods;
type Work = (deps: Deps, input: never, correlationId: string) => Promise<unknown>;

/**
 * D-166 item 4's `final_extra` part (a booking's final price above what was approved) is in the
 * contract but not built here (Task 3's wallet PR): refused before anything is read, redeemed or
 * sent to Stripe, so an approval for it stays unused (D-169 L3, the D-156 placeholder pattern).
 */
function notFinalExtra(input: { part?: string | undefined }): void {
  if (input.part === "final_extra") throw refuse("UNAVAILABLE");
}

const METHODS: Record<Method, Work> = {
  getBalance: () => getBalance(),
  createTopUpLink: () => createTopUpLink(),
  hold: (deps, input: Parameters<typeof hold>[1], correlationId) => {
    notFinalExtra(input);
    return hold(deps, input, correlationId);
  },
  capture,
  release,
  createPaymentLink: (deps, input: Parameters<typeof createPaymentLink>[1], correlationId) => {
    notFinalExtra(input);
    return createPaymentLink(deps, input, correlationId);
  },
  refund: (deps, input: RefundInput, correlationId) =>
    refund(deps, input, correlationId, ORDER_BOOKING_REASONS),
  compensateVendor,
  getLedger: (deps, input: Parameters<typeof getLedger>[1]) => getLedger(deps, input),
  runPayouts,
  createConnectOnboardingLink,
  closeWallet: (deps, input: { userId: string }) => closeWallet(deps, input),
  getVendorStatement: (deps, input: Parameters<typeof getVendorStatement>[1]) =>
    getVendorStatement(deps, input),
  getCheckoutUrl: (deps, input: Parameters<typeof getCheckoutUrl>[1]) =>
    getCheckoutUrl(deps, input),
  getPaymentSession: (deps, input: Parameters<typeof getPaymentSession>[1]) =>
    getPaymentSession(deps, input),
  listVendorPayouts: (deps, input: Parameters<typeof listVendorPayouts>[1]) =>
    listVendorPayouts(deps, input),
  getVendorEarnings: (deps, input: Parameters<typeof getVendorEarnings>[1]) =>
    getVendorEarnings(deps, input),
  getChargebackCase: (deps, input: { caseId: string }) => getChargebackCase(deps, input),
  submitChargebackEvidence,
  // The Vault (D-156; src/vault.ts).
  createVaultLink,
  getVault,
  startCardSetup,
  setDefaultCard,
  removeCard,
  listCards: (deps, input: { userId: string }) => listCards(deps, input),
  getDefaultCard: (deps, input: { userId: string }) => getDefaultCard(deps, input),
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

export function createHandlers(deps: Deps) {
  async function call(method: Method, work: Work, input: unknown, meta: unknown): Promise<unknown> {
    const parsedMeta = RpcMeta.safeParse(meta);
    if (!parsedMeta.success) throw refuse("VALIDATION_FAILED");
    const { correlationId } = parsedMeta.data;
    const log = deps.logger(correlationId);
    const def = walletPaymentsMethods[method];
    try {
      const parsed = def.input.safeParse(input);
      if (!parsed.success) throw refuse("VALIDATION_FAILED");
      const output = await work(deps, parsed.data as never, correlationId);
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
      (input: unknown, meta: unknown) => call(m, METHODS[m], input, meta),
    ]),
  ) as Record<Method, (input: unknown, meta: unknown) => Promise<unknown>>;

  return {
    ...methods,
    /** admin-service's refund door: goodwill and other only, always with staff approvals. */
    refundAdmin: (input: unknown, meta: unknown) =>
      call("refund", (d, i: RefundInput, c) => refund(d, i, c, ADMIN_REASONS), input, meta),
    /** The customer's Dovo Points (internal; the Vault page's contract comes with step 14). */
    pointsOf: (userId: string) => pointsOf(deps, userId),
    /** A queue message: VALIDATION_FAILED for one that breaks its contract (dead-letter it). */
    handleEvent: (body: unknown) => handleEvent(deps, body),
    runDaily: (correlationId: string) => runDaily(deps, deps.logger(correlationId)),
    /** Every minute: open links on our pay page past their expiry are voided (D-152). */
    sweepLinks: (correlationId: string) => sweepLinks(deps, correlationId),
    /**
     * Every minute, at the cron's scheduled time: authorisations still held within 48 hours of
     * their lapse, and once a day those past it, told to ops (D-165).
     */
    alertLapsingHolds: (correlationId: string, at: number) =>
      alertLapsingHolds(deps, correlationId, at),
  };
}

export type Handlers = ReturnType<typeof createHandlers>;
