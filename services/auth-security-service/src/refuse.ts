import { ERROR_CODES } from "@heydovo/contracts";
import type { KnownErrorCode } from "@heydovo/contracts";

import { AppError } from "./lib/errors";

/**
 * A refusal with one of the contract's codes (packages/contracts ERROR_CODES) and its status. The
 * message is the same for every auth refusal (docs/AUTH.md §8: generic errors on auth routes), and
 * nothing from the input or the cause is attached: an input can hold a token or a session.
 */
export const GENERIC_MESSAGE = "The request could not be completed";

export function refuse(code: KnownErrorCode): AppError {
  return new AppError(code, ERROR_CODES[code], GENERIC_MESSAGE);
}

/**
 * A refusal caused by our own data or code breaking a rule (a stored record or an output the
 * contract does not accept): the caller gets `code` with the generic message, and src/handlers.ts
 * logs `reason` at error. `reason` is a fixed text written here in the code, never data.
 */
export class InvariantRefusal extends AppError {
  readonly internalReason: string;

  constructor(code: KnownErrorCode, reason: string) {
    super(code, ERROR_CODES[code], GENERIC_MESSAGE);
    this.internalReason = reason;
  }
}

export const invariant = (code: KnownErrorCode, reason: string): InvariantRefusal =>
  new InvariantRefusal(code, reason);
