declare namespace NodeJS {
  interface ProcessEnv {
    /** Inlined at build time by next.config.ts (`env`): the build's environment. */
    readonly HEYDOVO_BUILD_ENVIRONMENT?: string;
    /** Turnstile's site key: a public value (docs/ENV.md), inlined at build time. */
    readonly NEXT_PUBLIC_TURNSTILE_SITE_KEY?: string;
    /** Stripe's publishable key for the pay page (D-152): public, one per build (docs/ENV.md). */
    readonly NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY?: string;
  }
}
