import { z } from "zod";

/**
 * Every error code a service may return, with its HTTP status (docs/CONTRACTS.md, "Conventions").
 * Codes are UPPER_SNAKE. Adding a code is backward compatible; changing what one means is not.
 */
export const ERROR_CODES = {
  // Any service
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  UNAVAILABLE: 503,

  // Sessions, links, OTP, PIN, codes and approvals (auth-security)
  SESSION_INVALID: 401,
  TWO_FACTOR_REQUIRED: 403,
  TURNSTILE_FAILED: 403,
  LINK_INVALID: 404,
  LINK_EXPIRED: 410,
  LINK_USED: 410,
  OTP_INCORRECT: 400,
  OTP_EXPIRED: 410,
  OTP_SEND_LIMIT: 429,
  PIN_INCORRECT: 400,
  PIN_WEAK: 400,
  PIN_MISMATCH: 400,
  PIN_REUSED: 400,
  PIN_LOCKED: 423,
  PIN_RESET_REQUIRED: 423,
  PIN_RESET_HOLD: 403,
  /** This step needs an OTP on the same link first (AUTH.md §2 step-up). */
  OTP_REQUIRED: 403,
  CODE_INCORRECT: 400,
  CODE_LOCKED: 423,
  APPROVAL_INVALID: 403,
  STAFF_APPROVAL_REQUIRED: 403,
  ACCOUNT_FROZEN: 423,
  BLOCKED: 423,
  BLOCK_NOT_LIFTABLE: 409,

  // Users and vendors
  NOT_SERVED: 422,
  USER_NOT_VERIFIED: 403,
  PHONE_IN_USE: 409,
  PHONE_NOT_VERIFIED: 409,
  /** The account already has an open vendor application. */
  APPLICATION_OPEN: 409,
  OPEN_ORDERS: 409,
  VENDOR_CLOSED: 409,
  VENDOR_NOT_APPROVED: 409,
  DOCUMENT_INVALID: 422,
  SLOT_TAKEN: 409,

  // Catalogue, orders and bookings
  OUT_OF_STOCK: 409,
  RESTRICTED_ITEM: 422,
  SUMMARY_CHANGED: 409,
  QUOTE_EXPIRED: 410,
  INVALID_TRANSITION: 409,
  PICKUP_CODE_INCORRECT: 400,
  PICKUP_CODE_LOCKED: 423,
  NOT_ELIGIBLE: 409,
  /** A delivery needs the customer's first name for the courier; Dovo asks and saves it (D-129). */
  FIRST_NAME_REQUIRED: 422,
  /** A delivery needs the customer's phone for the courier; Dovo asks for one or offers pickup (D-136). */
  PHONE_REQUIRED: 422,

  // Money (wallet-payments)
  INSUFFICIENT_FUNDS: 402,
  LIMIT_EXCEEDED: 422,
  REFUND_EXCEEDS_PAID: 422,
  /** Over an automatic limit: nothing moved, and a person decides (never an automatic denial). */
  REVIEW_REQUIRED: 409,
  OPEN_HOLDS: 409,
  /** Goes with closing a wallet (D-089, D-156) once no method returns it. */
  WALLET_NOT_EMPTY: 409,
  PAYOUT_ACCOUNT_MISSING: 409,

  // Delivery
  NO_COVERAGE: 422,
  /**
   * The courier service refused this request itself, such as a phone number it does not take (D-241):
   * never an outage (UNAVAILABLE), so asking the same again gets the same answer.
   */
  COURIER_REFUSED: 422,
} as const;

export type KnownErrorCode = keyof typeof ERROR_CODES;

export const KnownErrorCode = z.enum(
  Object.keys(ERROR_CODES) as [KnownErrorCode, ...KnownErrorCode[]],
);

/**
 * The standard error shape. A client must accept a code it does not know yet, so `code` is any
 * UPPER_SNAKE string here; `KnownErrorCode` is the list this version can produce.
 */
export const ErrorBody = z
  .object({
    error: z.object({
      code: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/),
      message: z.string().min(1).max(500),
      requestId: z.string().min(1).max(128),
      details: z.unknown().optional(),
    }),
  })
  .meta({ id: "ErrorBody" });

export type ErrorBody = z.infer<typeof ErrorBody>;
