import { RpcMeta, vendorServiceMethods } from "@heydovo/contracts";
import type { KnownErrorCode, StaffActor, VendorActor } from "@heydovo/contracts";

import { AppError } from "./lib/errors";
import {
  confirmStaffPhone,
  getSetup,
  getUploadUrl,
  getVendorDocumentFile,
  saveSetup,
  setPaused,
  startStaffPhoneVerification,
  updateProfile,
  uploadDocument,
} from "./portal";
import type { PortalDeps } from "./portal";
import { refuse } from "./refuse";
import { getStaffDocumentFile, reviewDocument, setStatus } from "./review";
import {
  apply,
  getAlertRecipients,
  getApplication,
  getApplicationUploadUrl,
  getAvailability,
  getPayoutAccount,
  getPayoutContact,
  getPickupLocation,
  getStaffByPhone,
  getVendor,
  getVendorTimezone,
  handleEvent,
  holdSlot,
  listCandidates,
  releaseSlot,
  runDaily,
  uploadApplicationDocument,
} from "./system";

/**
 * Every method of the contract, independent of how it is reached (src/index.ts puts each on its
 * caller's entrypoint). Every call:
 * - takes `(input, meta)` as packages/sdk sends it, and validates both and its output against
 *   packages/contracts (an output that breaks it is a bug: logged at error, INTERNAL_ERROR);
 * - refuses only with the method's own codes, or those any service may answer, with one generic
 *   message; anything unexpected (a database or provider failure, a bug) is UNAVAILABLE;
 * - logs only the method, the code and an error's type and SQLSTATE: never the input.
 */

type Method = keyof typeof vendorServiceMethods;
type Work = (deps: PortalDeps, input: never, correlationId: string) => Promise<unknown>;

const METHODS: Record<Method, Work> = {
  apply,
  getApplication,
  getApplicationUploadUrl,
  getVendor,
  updateProfile,
  getUploadUrl,
  reviewDocument,
  setStatus,
  listCandidates,
  getAvailability,
  holdSlot,
  releaseSlot,
  getStaffByPhone,
  getPayoutAccount,
  getPickupLocation,
  getPayoutContact,
  getVendorTimezone,
  startStaffPhoneVerification,
  confirmStaffPhone,
  getAlertRecipients,
  getSetup,
  saveSetup,
  uploadDocument,
  uploadApplicationDocument,
  // The vendor portal's owner, or Hey Dovo staff through admin-service (D-194).
  getDocumentFile: (deps, input: { actor: VendorActor | StaffActor; documentId: string }) =>
    input.actor.kind === "staff"
      ? getStaffDocumentFile(deps, { actor: input.actor, documentId: input.documentId })
      : getVendorDocumentFile(deps, { actor: input.actor, documentId: input.documentId }),
  pauseLocation: (deps, input: Parameters<typeof setPaused>[1], correlationId) =>
    setPaused(deps, input, true, correlationId),
  resumeLocation: (deps, input: Parameters<typeof setPaused>[1], correlationId) =>
    setPaused(deps, input, false, correlationId),
};

const ANY_METHOD: readonly string[] = [
  "VALIDATION_FAILED",
  "IDEMPOTENCY_KEY_REUSED",
  "UNAVAILABLE",
];

/** SQLSTATEs that mean the input itself was refused: a check, an unknown timezone. */
const INPUT_STATES = new Set(["23514", "22023"]);
/** PostGIS reports a bad geometry as XX000: the caller's fault only where one is written. */
const GEOMETRY_METHODS: ReadonlySet<string> = new Set(["updateProfile"]);

const sqlState = (error: unknown): string | undefined => {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as Record<string, unknown>)["code"];
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
};

export function createHandlers(deps: PortalDeps) {
  async function call(method: Method, input: unknown, meta: unknown): Promise<unknown> {
    const parsedMeta = RpcMeta.safeParse(meta);
    if (!parsedMeta.success) throw refuse("VALIDATION_FAILED");
    const { correlationId } = parsedMeta.data;
    const log = deps.logger(correlationId);
    const def = vendorServiceMethods[method];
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
      const state = sqlState(error);
      if (
        state !== undefined &&
        (INPUT_STATES.has(state) || (state === "XX000" && GEOMETRY_METHODS.has(method)))
      ) {
        log.info("refused", { method, code: "VALIDATION_FAILED", sqlState: state });
        throw refuse("VALIDATION_FAILED");
      }
      log.error("failed", {
        method,
        errorType: error instanceof Error ? error.name : typeof error,
        sqlState: state,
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
    runDaily: (correlationId: string) => runDaily(deps, correlationId),
  };
}

export type Handlers = ReturnType<typeof createHandlers>;
