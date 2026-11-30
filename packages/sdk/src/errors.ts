import { ERROR_CODES } from "@heydovo/contracts";

/**
 * Errors the sdk raises. They carry the method id, a code and an HTTP status, and nothing from the
 * input or the remote error's message: an input can hold a PIN, a code or a token, and a remote
 * message is not ours to forward. No `cause` either, because a cause can hold the arguments.
 */

const CODE_SHAPE = /^[A-Z][A-Z0-9_]{2,63}$/;

/** A definite answer from the service: it refused, with this code. Safe to show to the caller. */
export class RpcError extends Error {
  override readonly name = "RpcError";
  /** A known code (packages/contracts ERROR_CODES), or a newer one this version does not know. */
  readonly code: string;
  readonly status: number;
  readonly methodId: string;

  constructor(methodId: string, code: string, status: number) {
    super(`${methodId} failed: ${code}`);
    this.code = code;
    this.status = status;
    this.methodId = methodId;
  }
}

/**
 * A write whose outcome is unknown: it timed out or the connection broke after it was sent, so it
 * may or may not have happened. Never treat it as a failure. Resolve it by sending the same command
 * again with the same idempotency key from a durable place (a Queue retry, a Workflow step, a DO
 * alarm): the service then returns its first answer (docs/SYSTEM_DESIGN.md, point 16).
 */
export class RpcOutcomeUnknownError extends Error {
  override readonly name = "RpcOutcomeUnknownError";
  readonly code = "OUTCOME_UNKNOWN";
  readonly methodId: string;
  /** Present for `idempotency: "key"` writes, so the caller can re-send exactly the same command. */
  readonly idempotencyKey: string | undefined;

  constructor(methodId: string, idempotencyKey: string | undefined) {
    super(`${methodId}: outcome unknown`);
    this.methodId = methodId;
    this.idempotencyKey = idempotencyKey;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";

const knownStatus = (code: string): number | undefined =>
  Object.hasOwn(ERROR_CODES, code) ? ERROR_CODES[code as keyof typeof ERROR_CODES] : undefined;

/**
 * Reads the code a service attached to a thrown error. Workers RPC keeps a thrown error's
 * serializable own properties (enhanced error serialization, on for our compatibility date) but not
 * its class, so the code is read from the `code` property, never with `instanceof`.
 */
export function remoteCode(error: unknown): { code: string; status: number } | undefined {
  if (!isRecord(error)) return undefined;
  const code = error["code"];
  if (typeof code !== "string" || !CODE_SHAPE.test(code)) return undefined;
  const status = error["status"];
  const fromError =
    typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599
      ? status
      : undefined;
  return { code, status: fromError ?? knownStatus(code) ?? 500 };
}

/** Codes any service may return (packages/contracts ERROR_CODES, "Any service"). */
export const ANY_SERVICE_CODES: readonly string[] = [
  "VALIDATION_FAILED",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "METHOD_NOT_ALLOWED",
  "CONFLICT",
  "IDEMPOTENCY_KEY_REUSED",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
  "UNAVAILABLE",
];

/** Is it an error the service itself raised (a code), as opposed to a broken connection? */
export const isRemoteError = (error: unknown): boolean => remoteCode(error) !== undefined;
