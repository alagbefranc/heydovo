declare namespace NodeJS {
  interface ProcessEnv {
    /** Inlined at build time by next.config.ts (`env`): the build's environment. */
    readonly HEYDOVO_BUILD_ENVIRONMENT?: string;
    /** Turnstile's site key: a public value (docs/ENV.md), inlined at build time. */
    readonly NEXT_PUBLIC_TURNSTILE_SITE_KEY?: string;
  }
}
