declare namespace NodeJS {
  interface ProcessEnv {
    /**
     * The environment the build was made for, inlined at build time by next.config.ts (`env`).
     * Read it only through src/config/environment.ts.
     */
    readonly HEYDOVO_BUILD_ENVIRONMENT?: string;
  }
}
