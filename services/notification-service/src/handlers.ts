import { notificationMethods, RpcMeta } from "@heydovo/contracts";
import type { KnownErrorCode } from "@heydovo/contracts";

import type { Deps } from "./deps";
import { handleEvent, runDaily, sendDueReminders } from "./events";
import { AppError } from "./lib/errors";
import { uuidv7 } from "./lib/ids";
import { handleEmailEvent } from "./email-events";
import {
  deletePushSubscription,
  getPreferences,
  savePushSubscription,
  setPreference,
} from "./portal";
import { refuse } from "./refuse";
import { sendEmailConfirm, sendSecurityCode } from "./security-email";

/**
 * Every RPC method of the contract (src/index.ts puts the two security emails on
 * AuthSecurityEmailApi and the four portal methods on VendorPortalApi). Every call:
 * - takes `(input, meta)` as packages/sdk sends it, validates both and its output against
 *   packages/contracts;
 * - refuses only with the method's own codes or those any method may answer, with one generic
 *   message; anything unexpected (a database, user-service or Email Service failure) is
 *   UNAVAILABLE;
 * - logs only the method, the code and an error's type and SQLSTATE: never the input (a code, a
 *   hash, a link) or an error's message.
 */

type Method = keyof typeof notificationMethods;
type Work = (deps: Deps, input: never, correlationId: string) => Promise<unknown>;

/**
 * The text with a link Meta Muse asked for (docs/ALGORITHMS.md §24): in the contract, not built
 * yet. It reads, writes and sends nothing, and is on no entrypoint.
 */
const sendClientLink: Work = () => Promise.reject(refuse("UNAVAILABLE"));

const METHODS: Record<Method, Work> = {
  sendSecurityCode,
  sendEmailConfirm,
  sendClientLink,
  savePushSubscription,
  deletePushSubscription,
  getPreferences,
  setPreference,
};

const ANY_METHOD: readonly string[] = [
  "VALIDATION_FAILED",
  "IDEMPOTENCY_KEY_REUSED",
  "UNAVAILABLE",
];

export const sqlState = (error: unknown): string | undefined => {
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
    const def = notificationMethods[method];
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

  return {
    sendSecurityCode: (input: unknown, meta: unknown) => call("sendSecurityCode", input, meta),
    sendEmailConfirm: (input: unknown, meta: unknown) => call("sendEmailConfirm", input, meta),
    sendClientLink: (input: unknown, meta: unknown) => call("sendClientLink", input, meta),
    savePushSubscription: (input: unknown, meta: unknown) =>
      call("savePushSubscription", input, meta),
    deletePushSubscription: (input: unknown, meta: unknown) =>
      call("deletePushSubscription", input, meta),
    getPreferences: (input: unknown, meta: unknown) => call("getPreferences", input, meta),
    setPreference: (input: unknown, meta: unknown) => call("setPreference", input, meta),
    /** A message from Email Service's event queue (bounces, complaints; src/email-events.ts). */
    handleEmailEvent: (body: unknown) => handleEmailEvent(deps, body, uuidv7()),
    /** A queue message: "invalid" for one that breaks its contract (dead-letter it). */
    handleEvent: (body: unknown) => handleEvent(deps, body),
    /** Every minute: the new-order reminders that are due (§17). */
    sendDueReminders: (correlationId: string) => sendDueReminders(deps, correlationId),
    /** Daily: retention (§22). */
    runDaily: (correlationId: string) => runDaily(deps, correlationId),
  };
}

export type Handlers = ReturnType<typeof createHandlers>;
