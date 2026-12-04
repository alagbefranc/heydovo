// Made-up test values only: never a real Stripe key or signing secret. They have the right shape,
// so the Worker's real configuration loads in tests; every outbound call is blocked
// (vitest.config.ts), so nothing could reach Stripe with them anyway. Joined at run time so no
// key-shaped literal sits in the repository for a secret scanner to flag.
export const FAKE_STRIPE_SECRET_KEY = ["rk", "test", "FAKExFAKExFAKExFAKExNOTxREAL"].join("_");
export const FAKE_WEBHOOK_SECRET = ["whsec", "FAKExFAKExFAKExNOTxREAL"].join("_");
export const FAKE_CONNECT_WEBHOOK_SECRET = ["whsec", "FAKExCONNECTxNOTxREAL"].join("_");
