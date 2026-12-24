import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, wallet-payments-service), checked at start-up (rule 8).
 * - STRIPE_SECRET_KEY: a restricted key (`rk_`), test mode outside production and live mode only
 *   in production, so a live key can never be used by a test environment by mistake. Staging also
 *   takes a full test key (`sk_test_`, D-140); a full live key (`sk_live_`) is refused everywhere.
 * - STRIPE_WEBHOOK_SECRET, STRIPE_CONNECT_WEBHOOK_SECRET: the two endpoints' signing secrets.
 * - SECURE_PAGES_URL, VENDOR_PORTAL_URL: where Stripe returns the customer and the vendor owner.
 * - PAY_LINK_MODE (D-152): `checkout` (the default; production until the owner flips it) or
 *   `embedded` (our pay page with Stripe's Payment Element; staging from the secure-pages step).
 *   Anything else refuses.
 * - PAYOUT_SETUP_ENABLED (D-248): `true` lets a store's owner set up their payout account; `false`,
 *   the default, answers UNAVAILABLE. Off until the store portal has the page Stripe returns to.
 * None is ever logged (src/lib/logger.ts redacts every key that names a secret).
 */
export const Config = BaseEnv.extend({
  STRIPE_SECRET_KEY: z.string().regex(/^(rk_(test|live)|sk_test)_[A-Za-z0-9_]{10,250}$/),
  STRIPE_WEBHOOK_SECRET: z.string().regex(/^whsec_[A-Za-z0-9_]{10,250}$/),
  STRIPE_CONNECT_WEBHOOK_SECRET: z.string().regex(/^whsec_[A-Za-z0-9_]{10,250}$/),
  SECURE_PAGES_URL: z.url({ protocol: /^https$/ }),
  VENDOR_PORTAL_URL: z.url({ protocol: /^https$/ }),
  PAY_LINK_MODE: z.enum(["checkout", "embedded"]).default("checkout"),
  PAYOUT_SETUP_ENABLED: z.enum(["true", "false"]).default("false"),
}).refine(
  (env) =>
    env.STRIPE_SECRET_KEY.startsWith(env.ENVIRONMENT === "prod" ? "rk_live_" : "rk_test_") ||
    (env.ENVIRONMENT === "staging" && env.STRIPE_SECRET_KEY.startsWith("sk_test_")),
  {
    message: "Stripe key mode does not match the environment",
    path: ["STRIPE_SECRET_KEY"],
  },
);

export type Config = z.output<typeof Config>;
