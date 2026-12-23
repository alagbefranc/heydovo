import { authSecurityMethods, RpcMeta } from "@heydovo/contracts";
import type { LinkPurpose, ServiceName } from "@heydovo/contracts";

import { listBlocks } from "./blocks";
import { finishEmailCode, startEmailCode } from "./email-codes";
import type { Defer } from "./email-codes";
import type { EmailCodeDeps } from "./email-codes";
import { cancelFactor, removeFactor, startFactorAdd } from "./factor-page";
import { freeze, liftBlock, unfreeze } from "./freeze";
import type { FreezeDeps } from "./freeze";
import { AppError } from "./lib/errors";
import { resolveLink } from "./links";
import { startOtp, verifyOtp } from "./otp";
import type { OtpDeps } from "./otp";
import { getSpendAllowance, redeemApproval, setPin, verifyPin } from "./pins";
import { getVaultChangeState, redeemVaultPass, verifyVaultPin } from "./vault";
import type { PinDeps } from "./pins";
import {
  finishPasskeyCheck,
  finishPasskeyRegistration,
  startPasskeyCheck,
  startPasskeyRegistration,
} from "./passkeys";
import type { PasskeyDeps } from "./passkeys";
import { InvariantRefusal, refuse } from "./refuse";
import { consumeSecureLinks, createSecureLink } from "./secure-links";
import { addEmail, confirmEmail } from "./setup-email";
import type { SetupEmailDeps } from "./setup-email";
import { approveStaffAction, redeemStaffApprovals } from "./staff-approvals";
import type { LinkCreationDeps } from "./secure-links";
import { verifyApplicantSession, verifyStaffSession, verifyVendorSession } from "./sessions";
import type { SessionDeps } from "./sessions";
import type { StaffApprovalDeps } from "./staff-approvals";
import {
  createVendorActionLink,
  getCommandPolicy,
  issueActionCode,
  recordCommandSignal,
  useVendorActionLink,
  verifyActionCode,
} from "./vendor-actions";
import type { VendorActionDeps } from "./vendor-actions";

/**
 * The methods of slices 1, 1b, 2, 3, 4 and 5, independent of how they are reached: src/index.ts puts each on its
 * entrypoint. Every call:
 * - takes `(input, meta)` as packages/sdk sends it: `meta` is `RpcMeta` (the correlationId);
 * - validates its input and its output against packages/contracts;
 * - refuses with a contract code and the one generic message (src/refuse.ts); a refusal caused by
 *   our own data or an output that breaks its contract is a bug, logged at error with its reason;
 * - turns anything unexpected (a database or network failure, a bug) into UNAVAILABLE: fail closed,
 *   and nothing from the failure reaches the caller;
 * - logs only the method, the code and, for a failure, the error's name and SQLSTATE: never the
 *   input (a token, a session, a PIN, an approval id), a hash, a pepper, an email or the error's
 *   message.
 */

export type Deps = SessionDeps &
  PinDeps &
  OtpDeps &
  LinkCreationDeps &
  FreezeDeps &
  StaffApprovalDeps &
  VendorActionDeps &
  PasskeyDeps &
  EmailCodeDeps &
  SetupEmailDeps;

const sqlState = (error: unknown): string | undefined => {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as Record<string, unknown>)["code"];
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
};

/** Work already started runs to its end; only the Worker's `waitUntil` keeps it alive after. */
const noDefer: Defer = (work) => {
  void work;
};

export function createHandlers(deps: Deps) {
  async function run<T>(
    method: string,
    meta: unknown,
    work: (correlationId: string) => Promise<T>,
  ): Promise<T> {
    const parsedMeta = RpcMeta.safeParse(meta);
    if (!parsedMeta.success) throw refuse("VALIDATION_FAILED");
    const { correlationId } = parsedMeta.data;
    const log = deps.logger(correlationId);
    try {
      return await work(correlationId);
    } catch (error) {
      if (error instanceof InvariantRefusal) {
        log.error("invariant broken", { method, code: error.code, reason: error.internalReason });
        throw refuse(error.code as Parameters<typeof refuse>[0]);
      }
      if (error instanceof AppError) {
        log.info("refused", { method, code: error.code });
        throw refuse(error.code as Parameters<typeof refuse>[0]);
      }
      log.error("failed", {
        method,
        errorName: error instanceof Error ? error.name : typeof error,
        sqlState: sqlState(error),
      });
      throw refuse("UNAVAILABLE");
    }
  }

  /**
   * Meta Muse's link methods (docs/ALGORITHMS.md §24): in the contract, not built, on no entrypoint.
   * The input is checked, then UNAVAILABLE; nothing is read or written.
   */
  const notBuilt =
    (method: "startClientLink" | "redeemClientLink" | "getClientAccess" | "endClientLink") =>
    (input: unknown, meta: unknown): Promise<never> =>
      run(method, meta, () => {
        const valid = authSecurityMethods[method].input.safeParse(input).success;
        return Promise.reject(refuse(valid ? "UNAVAILABLE" : "VALIDATION_FAILED"));
      });

  return {
    startClientLink: notBuilt("startClientLink"),
    redeemClientLink: notBuilt("redeemClientLink"),
    getClientAccess: notBuilt("getClientAccess"),
    endClientLink: notBuilt("endClientLink"),
    resolveLink: (input: unknown, meta: unknown) =>
      run("resolveLink", meta, (correlationId) => resolveLink(deps, input, correlationId)),
    verifyVendorSession: (input: unknown, meta: unknown) =>
      run("verifyVendorSession", meta, (correlationId) =>
        verifyVendorSession(deps, input, correlationId),
      ),
    verifyApplicantSession: (input: unknown, meta: unknown) =>
      run("verifyApplicantSession", meta, (correlationId) =>
        verifyApplicantSession(deps, input, correlationId),
      ),
    verifyStaffSession: (input: unknown, meta: unknown) =>
      run("verifyStaffSession", meta, (correlationId) =>
        verifyStaffSession(deps, input, correlationId),
      ),
    listBlocks: (input: unknown, meta: unknown) =>
      run("listBlocks", meta, (correlationId) => listBlocks(deps, input, correlationId)),
    setPin: (input: unknown, meta: unknown) =>
      run("setPin", meta, (correlationId) => setPin(deps, input, correlationId)),
    verifyPin: (input: unknown, meta: unknown) =>
      run("verifyPin", meta, (correlationId) => verifyPin(deps, input, correlationId)),
    redeemApproval: (input: unknown, meta: unknown) =>
      run("redeemApproval", meta, () => redeemApproval(deps, input)),
    getSpendAllowance: (input: unknown, meta: unknown) =>
      run("getSpendAllowance", meta, () => getSpendAllowance(deps, input)),
    verifyVaultPin: (input: unknown, meta: unknown) =>
      run("verifyVaultPin", meta, (correlationId) => verifyVaultPin(deps, input, correlationId)),
    redeemVaultPass: (input: unknown, meta: unknown) =>
      run("redeemVaultPass", meta, () => redeemVaultPass(deps, input)),
    getVaultChangeState: (input: unknown, meta: unknown) =>
      run("getVaultChangeState", meta, () => getVaultChangeState(deps, input)),
    // Slice 3. The caller of an internal method is its entrypoint's, never a field (src/index.ts).
    /** `only`: the purposes this entrypoint allows, narrower than the caller's (AgentApi). */
    createSecureLink:
      (caller: ServiceName, only?: readonly LinkPurpose[]) => (input: unknown, meta: unknown) =>
        run("createSecureLink", meta, () => createSecureLink(deps, input, caller, only)),
    /** order-booking's alone (OrderBookingApi; D-169 M2). */
    consumeSecureLinks: (input: unknown, meta: unknown) =>
      run("consumeSecureLinks", meta, (correlationId) =>
        consumeSecureLinks(deps, input, correlationId),
      ),
    startOtp: (input: unknown, meta: unknown) =>
      run("startOtp", meta, (correlationId) => startOtp(deps, input, correlationId, "link")),
    verifyOtp: (input: unknown, meta: unknown) =>
      run("verifyOtp", meta, (correlationId) => verifyOtp(deps, input, correlationId, "link")),
    /** vendor-service's (`vendor_staff_phone`); on no entrypoint until the owner approves one. */
    startVendorOtp: (input: unknown, meta: unknown) =>
      run("startOtp", meta, (correlationId) => startOtp(deps, input, correlationId, "vendor")),
    verifyVendorOtp: (input: unknown, meta: unknown) =>
      run("verifyOtp", meta, (correlationId) => verifyOtp(deps, input, correlationId, "vendor")),
    /** `defer`: a cancelled replacement's address is dropped in user-service after the answer. */
    freeze: (input: unknown, meta: unknown, defer: Defer = noDefer) =>
      run("freeze", meta, (correlationId) => freeze(deps, input, correlationId, defer)),
    unfreeze: (input: unknown, meta: unknown) =>
      run("unfreeze", meta, (correlationId) => unfreeze(deps, input, correlationId)),
    startPasskeyCheck: (input: unknown, meta: unknown) =>
      run("startPasskeyCheck", meta, () => startPasskeyCheck(deps, input)),
    /** `defer` is the entrypoint's `ctx.waitUntil`: the send runs after the answer. */
    startEmailCode: (input: unknown, meta: unknown, defer: Defer) =>
      run("startEmailCode", meta, (correlationId) =>
        startEmailCode(deps, input, correlationId, defer),
      ),
    finishEmailCode: (input: unknown, meta: unknown) =>
      run("finishEmailCode", meta, () => finishEmailCode(deps, input)),
    finishPasskeyCheck: (input: unknown, meta: unknown) =>
      run("finishPasskeyCheck", meta, () => finishPasskeyCheck(deps, input)),
    startPasskeyRegistration: (input: unknown, meta: unknown) =>
      run("startPasskeyRegistration", meta, () => startPasskeyRegistration(deps, input)),
    finishPasskeyRegistration: (input: unknown, meta: unknown) =>
      run("finishPasskeyRegistration", meta, (correlationId) =>
        finishPasskeyRegistration(deps, input, correlationId),
      ),
    // Slice 6 part 3b-2: a first factor added later (D-079, D-096 items 3 to 5).
    startFactorAdd: (input: unknown, meta: unknown) =>
      run("startFactorAdd", meta, (correlationId) => startFactorAdd(deps, input, correlationId)),
    removeFactor: (input: unknown, meta: unknown, defer: Defer) =>
      run("removeFactor", meta, (correlationId) => removeFactor(deps, input, correlationId, defer)),
    cancelFactor: (input: unknown, meta: unknown, defer: Defer = noDefer) =>
      run("cancelFactor", meta, (correlationId) => cancelFactor(deps, input, correlationId, defer)),
    // Slice 6 part 3b-1: the setup page's email and its confirm link (D-096 items 1, 2 and 7).
    /** `defer` is the entrypoint's `ctx.waitUntil`: the confirm email is sent after the answer. */
    addEmail: (input: unknown, meta: unknown, defer: Defer) =>
      run("addEmail", meta, (correlationId) => addEmail(deps, input, correlationId, defer)),
    confirmEmail: (input: unknown, meta: unknown) =>
      run("confirmEmail", meta, (correlationId) => confirmEmail(deps, input, correlationId)),
    liftBlock: (input: unknown, meta: unknown) =>
      run("liftBlock", meta, (correlationId) => liftBlock(deps, input, correlationId)),
    // Slice 4: staff approvals (§20).
    approveStaffAction: (input: unknown, meta: unknown) =>
      run("approveStaffAction", meta, (correlationId) =>
        approveStaffAction(deps, input, correlationId),
      ),
    redeemStaffApprovals: (input: unknown, meta: unknown) =>
      run("redeemStaffApprovals", meta, () => redeemStaffApprovals(deps, input)),
    // Slice 5: vendor action links, action records and the step-up hour (§8, §14, §17).
    createVendorActionLink: (caller: ServiceName) => (input: unknown, meta: unknown) =>
      run("createVendorActionLink", meta, () => createVendorActionLink(deps, input, caller)),
    useVendorActionLink: (input: unknown, meta: unknown) =>
      run("useVendorActionLink", meta, () => useVendorActionLink(deps, input)),
    issueActionCode: (caller: ServiceName) => (input: unknown, meta: unknown) =>
      run("issueActionCode", meta, () => issueActionCode(deps, input, caller)),
    verifyActionCode: (input: unknown, meta: unknown) =>
      run("verifyActionCode", meta, () => verifyActionCode(deps, input)),
    getCommandPolicy: (input: unknown, meta: unknown) =>
      run("getCommandPolicy", meta, () => getCommandPolicy(deps, input)),
    recordCommandSignal: (input: unknown, meta: unknown) =>
      run("recordCommandSignal", meta, (correlationId) =>
        recordCommandSignal(deps, input, correlationId),
      ),
  };
}

export type Handlers = ReturnType<typeof createHandlers>;
