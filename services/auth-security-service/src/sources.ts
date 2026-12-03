import type { Locale, VendorStatus } from "@heydovo/contracts";

import { lastPinActivity } from "./allowance";
import type { PinStore } from "./pin-store";
import type { AuthStore } from "./store";

/**
 * What slice 1 needs from outside its own tables, each behind a small interface so the rule that
 * reads it is built now and the source arrives later.
 */

/**
 * A customer's PIN state (docs/ALGORITHMS.md §7), for `resolveLink`'s `pinState` and the first-spend
 * rules. From the `pins` table since slice 2 (`pinStateFromTable`); a user with no row has no state,
 * which src/links.ts treats as a PIN that is not set and fails closed where a spend rule needs it.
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

/** Slice 1's stand-in, kept for tests: no user has PIN state. */
export const noPinState: PinStateSource = {
  get: () => Promise.resolve(undefined),
};

/**
 * The state from `authsec.pins`. Activity is PIN activity (`lastPinActivity`, src/allowance.ts)
 * until orders and payments join at steps 12 and 13 (D-085 item 5). `exposureOtpPending` is false: a
 * PIN exposure sets RESET_REQUIRED (§15), and the reset that clears it starts the cooldown block,
 * which already asks for the code (src/links.ts).
 */
export function pinStateFromTable(pins: Pick<PinStore, "findPin">): PinStateSource {
  return {
    async get(userId) {
      const pin = await pins.findPin(userId);
      if (pin === undefined) return undefined;
      return {
        state:
          pin.lockedAt !== undefined
            ? "locked"
            : pin.resetRequiredAt !== undefined
              ? "reset_required"
              : "ok",
        lastSpendAt: pin.lastSpendAt,
        lastActivityAt: lastPinActivity(pin),
        exposureOtpPending: false,
      };
    },
  };
}

/** What a secure page shows about its person: user-service `getById` (step 7). */
export interface UserProfile {
  locale: Locale;
  firstName: string | undefined;
  /** The verified number, for the weak-PIN rule (its last digits); absent for a BSUID-only user. */
  phoneE164?: string | undefined;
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
 * A vendor's review status, never from the token (D-023): from this service's own cache,
 * `authsec.vendor_status_cache`, fed by vendor-service's `vendor.applied` and
 * `vendor.status_changed` events (D-083 item 1, D-084 item 5; the consumers come at step 9, so the
 * cache is empty until then and vendor sessions are UNAVAILABLE).
 */
export interface VendorStatusSource {
  /** The status, or undefined when it is not known (then the session check fails closed). */
  get(vendorId: string, correlationId: string): Promise<VendorStatus | undefined>;
}

/** The cache table, read through the store. A vendor not in it is undefined, never defaulted. */
export function vendorStatusFromCache(
  store: Pick<AuthStore, "findVendorStatus">,
): VendorStatusSource {
  return { get: (vendorId) => store.findVendorStatus(vendorId) };
}
