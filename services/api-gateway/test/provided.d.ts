// What vitest.config.ts provides to the tests (`inject`).
declare module "vitest" {
  interface ProvidedContext {
    wranglerServices: { binding: string; service: string; entrypoint?: string }[];
    wranglerStagingServices: { binding: string; service: string; entrypoint?: string }[];
  }
}

export {};
