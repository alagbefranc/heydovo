// Types for scripts/build-stamp.mjs (imported by test/build-stamp.test.ts).
export declare const STAMP_ENVIRONMENTS: readonly string[];
export declare function environmentFromRequiredServerFiles(json: string): string;
export declare function stampModule(environment: string): string;
export declare function writeBuildStamp(appDir: string): string;
