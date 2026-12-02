import type { Locale, VendorStatus } from "@heydovo/contracts";

/**
 * What slice 1 needs from outside its own tables, each behind a small interface so the rule that
 * reads it is built now and the source arrives later.
 */

/**
 * A customer's PIN state (docs/ALGORITHMS.md §7). The `pins` table is built with PIN hashing,
 * after the owner's final OK on the argon2id library (D-082 items 2 and 4), so slice 1 has no PIN
 * state at all: `noPinState` answers "no such state" (undefined) for everyone. src/links.ts treats
 * that as a PIN that is not set, and fails closed where a spend rule needs the state.
 */
export interface PinState {
  state: "ok" | "locked" | "reset_required";
  /** The last wallet spend approved with the PIN (a PIN approval), if any. */
  lastSpendAt: Date | undefined;
  /** The last activity that counts against the 90 days without activity (AUTH.md §2). */
  lastActivityAt: Date | undefined;
  /** A PIN exposure in chat (§15) is waiting for its first spend's one-time code. */
  exposureOtpPending: boolean;
}

export interface PinStateSource {
  get(userId: string): Promise<PinState | undefined>;
}

/** Slice 1's stand-in: there is no PIN table yet, so no user has PIN state. */
export const noPinState: PinStateSource = {
  get: () => Promise.resolve(undefined),
};

/** What a secure page shows about its person: user-service `getById` (step 7). */
export interface UserProfile {
  locale: Locale;
  firstName: string | undefined;
}

export interface UserProfileSource {
  /** Undefined when user-service cannot answer (not built yet, down, or no such user). */
  get(userId: string, correlationId: string): Promise<UserProfile | undefined>;
}

/** Until user-service is bound (step 7): nobody's profile can be read. */
export const noUserProfiles: UserProfileSource = {
  get: () => Promise.resolve(undefined),
};

/**
 * A vendor's review status, from vendor-service and never from the token (D-023). No contract
 * method lets auth-security ask vendor-service for it yet (`vendor.getVendor` does not list this
 * service as a caller; auth-security consumes `vendor.status_changed`, D-040): see CLAUDE.md,
 * "Built (step 6, slice 1)". Until a source exists, `noVendorStatus` fails closed.
 */
export interface VendorStatusSource {
  /** The status, or undefined when it cannot be had (then the session check fails closed). */
  get(vendorId: string, correlationId: string): Promise<VendorStatus | undefined>;
}

export const noVendorStatus: VendorStatusSource = {
  get: () => Promise.resolve(undefined),
};
