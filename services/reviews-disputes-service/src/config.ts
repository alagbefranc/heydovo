import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, reviews-disputes-service), checked at start-up (rule 8).
 * No secret: its bindings (HYPERDRIVE, EVIDENCE_BUCKET, EVIDENCE_COPIES) carry no credential.
 */
export const Config = BaseEnv;
