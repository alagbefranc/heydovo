import { z } from "zod";

/**
 * Platform settings: one typed schema with a default and a safe range for every value.
 * admin-service owns them; every other service reads them from the KV cache, which infra seeds
 * with `SETTINGS_DEFAULTS` (docs/BUILD_PLAN.md). A value outside its range is rejected, so a typo
 * in the admin portal cannot set a $2,500 service fee or a zero-minute link.
 */
const int = (min: number, max: number, fallback: number) =>
  z.int().min(min).max(max).default(fallback);

export const Settings = z.strictObject({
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

  /** After a PIN reset: hours the cap lasts, and the cap on wallet approvals in that time (§7). */
  postResetHoldHours: int(1, 168, 24),
  postResetCapCents: int(0, 100_000, 5_000),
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
  /** Minutes staff have to decide an over-cap booking before it is booked anyway (§19). */
  overCapDecisionMinutes: int(1, 60, 10),

  /** Days after completion before an order's money can be paid out (§13). */
  payoutDisputeBufferDays: int(0, 30, 7),
  /**
   * A refund decided by a person needs two staff approvals at or above this amount (§20).
   * 0 means every such refund needs two.
   */
  refundTwoPersonThresholdCents: int(0, 1_000_000, 0),

  /** Wallet limits (§6). */
  wallet: z
    .strictObject({
      maxBalanceCents: int(0, 1_000_000, 100_000),
      maxTopUpPerDayCents: int(0, 500_000, 50_000),
      firstWeekOrderCapPerDayCents: int(0, 500_000, 30_000),
    })
    .prefault({}),
});

export type Settings = z.infer<typeof Settings>;

/** What infra seeds the KV cache with. */
export const SETTINGS_DEFAULTS: Settings = Settings.parse({});

/**
 * Defaults the docs still mark [CONFIRM]. They are safe starting values, not decisions:
 * each one needs an answer before launch (docs/OPEN_ITEMS.md).
 */
export const SETTINGS_UNCONFIRMED = [
  "refundTwoPersonThresholdCents",
  "simChangeHoldHours",
  "overCapDecisionMinutes",
  "wallet.maxBalanceCents",
  "wallet.maxTopUpPerDayCents",
  "wallet.firstWeekOrderCapPerDayCents",
] as const;
