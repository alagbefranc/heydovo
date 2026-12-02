import { RpcMeta } from "@heydovo/contracts";

import { listBlocks } from "./blocks";
import { AppError } from "./lib/errors";
import { resolveLink } from "./links";
import { getSpendAllowance, redeemApproval, setPin, verifyPin } from "./pins";
import type { PinDeps } from "./pins";
import { InvariantRefusal, refuse } from "./refuse";
import { verifyApplicantSession, verifyStaffSession, verifyVendorSession } from "./sessions";
import type { SessionDeps } from "./sessions";

/**
 * The methods of slices 1, 1b and 2, independent of how they are reached: src/index.ts puts each on its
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

export type Deps = SessionDeps & PinDeps;

const sqlState = (error: unknown): string | undefined => {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as Record<string, unknown>)["code"];
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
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

  return {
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
  };
}

export type Handlers = ReturnType<typeof createHandlers>;
