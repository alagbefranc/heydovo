// Types for scripts/build-stamp.mjs (imported by test/build-stamp.test.ts).
export declare const STAMP_ENVIRONMENTS: readonly string[];
export interface Stamp {
  environment: string;
  earnings: boolean;
}
export declare function stampFromRequiredServerFiles(json: string): Stamp;
export declare function stampModule(environment: string, earnings: boolean): string;
export declare function writeBuildStamp(appDir: string): Stamp;
