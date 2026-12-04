import { ERROR_CODES } from "@heydovo/contracts";
import type { KnownErrorCode } from "@heydovo/contracts";

import { AppError } from "./lib/errors";

/**
 * A refusal with one of the contract's codes and its status. One generic message, and nothing
 * from the input or the cause: an input can hold an approval id or an amount someone should not learn from an error.
 */
export const GENERIC_MESSAGE = "The request could not be completed";

export function refuse(code: KnownErrorCode): AppError {
  return new AppError(code, ERROR_CODES[code], GENERIC_MESSAGE);
}
