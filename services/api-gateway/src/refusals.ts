import { ERROR_CODES } from "@heydovo/contracts";

import { AppError } from "./lib/errors";

/**
 * Every refusal the gateway sends: a code from packages/contracts with its own status, and a fixed
 * message per status, never text from a service or from the request (docs/SECURITY.md rule 13).
 * On auth, PIN, OTP, link and payment routes the message is GENERIC_MESSAGE for every code
 * (docs/AUTH.md §8).
 */

export const GENERIC_MESSAGE = "The request could not be completed";

const MESSAGES: Readonly<Record<number, string>> = {
  400: "Invalid request",
  401: "Sign-in required",
  402: "Payment required",
  403: "Not allowed",
  404: "Not found",
  405: "Method not allowed",
  409: "Conflict with the current state",
  410: "No longer valid",
  422: "Cannot be processed",
  423: "Locked",
  429: "Too many requests",
  500: "Something went wrong",
  503: "Service temporarily unavailable",
};

export function refusal(code: string, details?: unknown): AppError {
  const status = Object.hasOwn(ERROR_CODES, code)
    ? ERROR_CODES[code as keyof typeof ERROR_CODES]
    : 500;
  return new AppError(code, status, MESSAGES[status] ?? "Something went wrong", details);
}
