import { ERROR_CODES } from "@heydovo/contracts";
import type { KnownErrorCode } from "@heydovo/contracts";

import { AppError } from "./lib/errors";

/**
 * A refusal with one of the contract's codes and its status. One generic message, and nothing
 * from the input or the cause: an input can hold a phone number, a name, an address or an email.
 */
export const GENERIC_MESSAGE = "The request could not be completed";

export function refuse(code: KnownErrorCode): AppError {
  return new AppError(code, ERROR_CODES[code], GENERIC_MESSAGE);
}

/**
 * All a log line says about an error: its type, our own code or its SQLSTATE. Never the error
 * itself or its message, which can hold a host, a role, a statement or a value.
 */
export function errorFields(error: unknown): Record<"errorType" | "code" | "sqlState", unknown> {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    // A name is a class name; anything longer or odder is not logged.
    errorType: error instanceof Error && /^\w{1,40}$/.test(error.name) ? error.name : typeof error,
    code: error instanceof AppError ? error.code : undefined,
    // A SQLSTATE has a digit; a socket code (EPIPE) is not one.
    sqlState: typeof code === "string" && /^(?=.*\d)[0-9A-Z]{5}$/.test(code) ? code : undefined,
  };
}
