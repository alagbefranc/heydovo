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

/** A database error's SQLSTATE: the only part of one that is ever logged. */
export const sqlState = (error: unknown): string | undefined => {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as Record<string, unknown>)["code"];
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
};
