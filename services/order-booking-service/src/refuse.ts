import { ERROR_CODES } from "@heydovo/contracts";
import type { KnownErrorCode } from "@heydovo/contracts";

import { AppError } from "./lib/errors";

/**
 * A refusal with one of the contract's codes and its status. One generic message, and nothing
 * from the input or the cause. `details` only for INVALID_TRANSITION's TransitionConflict (§17).
 */
export const GENERIC_MESSAGE = "The request could not be completed";

export function refuse(code: KnownErrorCode, details?: unknown): AppError {
  return new AppError(code, ERROR_CODES[code], GENERIC_MESSAGE, details);
}
