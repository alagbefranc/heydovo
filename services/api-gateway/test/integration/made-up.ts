/**
 * The made-up secrets the real Workers get in test/integration (test only, never real values):
 * shared by vitest.integration.config.ts, which binds them, and the tests, which check that none
 * of them reaches a log.
 */
export const MADE_UP = {
  stripeWebhookSecret: `whsec_${"it".repeat(16)}`,
  stripeConnectWebhookSecret: `whsec_${"ic".repeat(16)}`,
  otpPepper: "it-otp-pepper-made-up-not-real-0123456789",
  pinPepper: "it-pin-pepper-made-up-not-real-0123456789",
  emailHashKey: "it-email-key-made-up-not-real-0123456789",
} as const;
