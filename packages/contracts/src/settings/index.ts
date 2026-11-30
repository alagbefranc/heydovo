import { z } from "zod";

/**
 * Platform settings: one typed schema with a default and a safe range for every value.
 * admin-service owns them; every other service reads them from the KV cache, which infra seeds
 * with `SETTINGS_DEFAULTS` (docs/BUILD_PLAN.md). A value outside its range is rejected, so a typo
 * in the admin portal cannot set a $2,500 service fee or a zero-minute link.
 */
const int = (min: number, max: number, fallback: number) =>
  z.int().min(min).max(max).default(fallback);

export const Settings = z
  .strictObject({
    /** Flat fee per order (root CLAUDE.md). */
    serviceFeeCents: int(0, 2_000, 250),
    /** Commission on the pre-tax subtotal: goods (product vendors) and trades (service vendors). */
    commissionBps: z
      .strictObject({ goods: int(0, 3_000, 500), trades: int(0, 3_000, 800) })
      .prefault({}),

    /** Minutes a vendor has to accept before the order is auto-cancelled (§5). */
    acceptTimeoutMin: int(1, 60, 10),
    /** Minutes a ready pickup order is held before it counts as unclaimed (§5). */
    pickupHoldMinutes: int(15, 1_440, 120),
    /** How far a pickup vendor may be (§1). */
    pickupMaxKm: int(1, 100, 25),
    /** Minutes a shown summary can still be confirmed (§4). */
    summaryTtlMin: int(5, 60, 30),

    /** How long each secure link lives (§8). */
    linkTtl: z
      .strictObject({
        pinApproveMin: int(1, 30, 10),
        setupMin: int(5, 120, 30),
        pinResetMin: int(5, 120, 30),
        topupMin: int(5, 120, 30),
        museLinkMin: int(5, 120, 30),
        clientsMin: int(5, 120, 30),
        notMeHours: int(1, 168, 72),
        /** The owner's own unfreeze page: OTP, then PIN (D-035). */
        unfreezeMin: int(5, 120, 30),
        trackDays: int(1, 30, 7),
      })
      .prefault({}),

    /** Wrong PINs in a row before the PIN is LOCKED (§7). */
    pinMaxAttempts: int(3, 10, 5),
    /** One-time codes (§9). */
    otp: z
      .strictObject({
        ttlMin: int(1, 15, 5),
        maxAttempts: int(3, 10, 5),
        maxSends: int(1, 5, 3),
        sendWindowMin: int(5, 60, 15),
      })
      .prefault({}),
    /** Days without activity before a user must verify again (§10). */
    reverifyInactiveDays: int(30, 365, 90),

    /**
     * After a PIN reset: for this many hours, wallet approvals above the cooldown amount (in total)
     * are blocked; the rest is paid by payment link (docs/AUTH.md §2, docs/ALGORITHMS.md §7).
     */
    pinResetCooldownHours: int(1, 168, 24),
    pinResetCooldownCents: int(0, 100_000, 5_000),
    /** Hours wallet approvals stay blocked after a reported SIM change or port (§7). */
    simChangeHoldHours: int(24, 168, 72),

    /** A cheaper courier wins unless it is this many minutes slower than the fastest (§11). */
    deliveryEtaToleranceMin: int(0, 60, 15),
    /** Adjustment applied to the courier quote before it is shown, in basis points (§19). */
    deliveryFeeAdjustmentBps: z.int().min(-5_000).max(5_000).default(0),
    /**
     * The most the platform absorbs when the courier's price rises after the summary (§19).
     * The customer never pays more than the summary showed.
     */
    deliveryAbsorbCapCents: int(0, 5_000, 500),
    /**
     * Above the cap, the customer is asked to pay only the part above it; a part smaller than this
     * is absorbed instead of asking (2026-11-30).
     */
    deliveryAskMinCents: int(0, 500, 100),
    /**
     * The most the platform absorbs when the customer does not answer. Above it the order is not
     * booked: it is cancelled with a full refund, the vendor is paid for prepared items and ops is
     * alerted (2026-11-30).
     */
    deliveryAbsorbMaxCents: int(0, 10_000, 1_500),
    /** Above the cap at booking: how long to wait for one re-quote from every provider (D-022). */
    overCapRequoteWaitMinutes: int(1, 10, 3),
    /** Above the cap after the re-quote: how long the customer has to choose before we book and absorb (D-022). */
    overCapReplyMinutes: int(1, 60, 10),

    /** Days after completion before an order's money can be paid out (§13). */
    payoutDisputeBufferDays: int(0, 30, 7),
    /** A refund decided by a person needs one staff approval up to this amount, and two above it (D-026). */
    refundTwoPersonThresholdCents: int(0, 1_000_000, 10_000),
    /**
     * What one staff member may approve alone in a rolling 24 hours (D-026). Above it, a second
     * approver is needed. Enforced by auth-security when it redeems the approvals.
     */
    refundStaffDailyCapCents: int(0, 5_000_000, 50_000),
    /** Automatic photo refunds per customer in a rolling window; beyond them staff review, never an automatic no (2026-11-30). */
    photoRefunds: z
      .strictObject({
        maxCount: int(0, 20, 2),
        maxCents: int(0, 100_000, 7_500),
        windowDays: int(1, 90, 30),
      })
      .prefault({}),
    /** Wrong codes allowed before a code stops working: the vendor step-up code, and a customer's "not me" code per alert (2026-11-30). */
    codeMaxTries: z
      .strictObject({ vendorStepUp: int(1, 10, 3), notMe: int(1, 10, 3) })
      .prefault({}),
    /** How long an OTP on a privacy page counts as the step-up for closing a wallet (D-038). */
    closeWalletStepUpMinutes: int(1, 30, 10),

    /** Wallet limits (§6). */
    wallet: z
      .strictObject({
        maxBalanceCents: int(0, 1_000_000, 100_000),
        maxTopUpPerDayCents: int(0, 500_000, 50_000),
        firstWeekOrderCapPerDayCents: int(0, 500_000, 30_000),
      })
      .prefault({}),
  })
  // The hard ceiling can never be below the cap: otherwise every unanswered over-cap order would
  // be cancelled while a small part above the cap was still absorbed (D-037).
  .refine((settings) => settings.deliveryAbsorbMaxCents >= settings.deliveryAbsorbCapCents, {
    message: "deliveryAbsorbMaxCents must be at least deliveryAbsorbCapCents",
    path: ["deliveryAbsorbMaxCents"],
  });

export type Settings = z.infer<typeof Settings>;

/** What infra seeds the KV cache with. */
export const SETTINGS_DEFAULTS: Settings = Settings.parse({});

/**
 * The KV key (in each environment's CONFIG_KV namespace) holding the whole settings value as JSON
 * in the shape of `Settings`, checked against it on read (D-057). infra writes `SETTINGS_DEFAULTS`
 * once (infra/terraform/modules/platform/settings-defaults.json, kept equal to it by a test);
 * admin-service later replaces the whole value. An incompatible change gets a new key
 * (`settings:v2`), never a different shape under this one.
 */
export const SETTINGS_KV_KEY = "settings:v1";

/**
 * Defaults the docs still mark [CONFIRM]. They are safe starting values, not decisions:
 * each one needs an answer before launch (docs/OPEN_ITEMS.md).
 */
export const SETTINGS_UNCONFIRMED = [
  "simChangeHoldHours",
  "wallet.maxBalanceCents",
  "wallet.maxTopUpPerDayCents",
  "wallet.firstWeekOrderCapPerDayCents",
] as const;
